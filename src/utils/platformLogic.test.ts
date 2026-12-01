import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyOnboardingIntent,
  CURATED_SIGN_PHRASES,
  findWordIndexAtCharOffset,
  matchCuratedSignPhrase,
  tokenizeForSpeechHighlight,
} from './intentClassifier.ts';
import { resolveVerifiedSign } from '../sign/signDictionary.ts';
import {
  analyzeDetectedObjects,
  buildSceneSignature,
  buildSpokenCvSummary,
  hasSceneChangedSignificantly,
  parseVisionVoiceCommand,
} from '../vision/spatialAnalyzer.ts';
import {
  decideSpeechEngineStrategy,
  detectSpeechLocale,
  inspectHindiVoiceSupport,
  selectBestVoice,
  type VoiceLike,
} from '../services/speechService.ts';
import {
  analyzeFrameForPlaceholder,
  getNextCameraDeviceId,
  isLikelyPhysicalWebcamLabel,
  isLikelyVirtualCameraLabel,
  sortCameraDevices,
  type CameraDeviceInfo,
} from '../services/cameraService.ts';
import { extractGroundingMetadata } from '../../server/geminiService.ts';
import {
  getUiStrings,
  normalizeAppLanguage,
  UI_TRANSLATIONS,
} from '../i18n/translations.ts';
import {
  buildVisionSpokenReport,
  isAssistantSpeechEcho,
  matchStartupVoiceOption,
  matchVisionVoiceCommand,
  STARTUP_ASSISTANT_OPTIONS,
  STARTUP_VOICE_PROMPT,
} from './voiceAssistantLogic.ts';

test('onboarding intent classifier understands Hinglish, Hindi, and English utterances', () => {
  const blindHi = classifyOnboardingIntent('Mujhe dikhai nahi deta');
  assert.equal(blindHi.profile, 'blind');
  assert.equal(blindHi.route, '/vision');

  const deafEn = classifyOnboardingIntent('I am deaf and use sign language');
  assert.equal(deafEn.profile, 'deaf');
  assert.equal(deafEn.route, '/sign');

  const dysHi = classifyOnboardingIntent('Mujhe padhne mein difficulty hoti hai');
  assert.equal(dysHi.profile, 'dyslexia');
  assert.equal(dysHi.route, '/reading');

  const speechEn = classifyOnboardingIntent('I cannot speak properly');
  assert.equal(speechEn.profile, 'speech');
  assert.equal(speechEn.route, '/speech');

  const unknown = classifyOnboardingIntent('random unrelated weather comment');
  assert.equal(unknown.profile, null);
  assert.equal(unknown.confidence, 0);
});

test('all curated sign phrases map to verified signs across ASL, BSL, and ISL with distinct grammar', () => {
  assert.ok(CURATED_SIGN_PHRASES.length >= 19);
  for (const phrase of CURATED_SIGN_PHRASES) {
    for (const lang of ['ASL', 'BSL', 'ISL'] as const) {
      const glosses = phrase.glossIdsByLang[lang];
      assert.ok(glosses.length > 0, `Empty glosses for ${phrase.id} in ${lang}`);
      for (const g of glosses) {
        assert.ok(
          resolveVerifiedSign(g),
          `Unverified sign gloss "${g}" in curated phrase "${phrase.id}" (${lang})`
        );
      }
      assert.ok(phrase.explanationByLang[lang].startsWith(lang));
    }
  }

  const asl = matchCuratedSignPhrase('I need help right now', 'ASL');
  const bsl = matchCuratedSignPhrase('I need help right now', 'BSL');
  const isl = matchCuratedSignPhrase('I need help right now', 'ISL');
  assert.deepEqual(asl?.glossIds, ['I_ME', 'NEED', 'HELP']);
  assert.deepEqual(bsl?.glossIds, ['HELP', 'I_ME', 'NEED']);
  assert.deepEqual(isl?.glossIds, ['I_ME', 'HELP', 'NEED']);
});

test('speech highlight tokenizer maps SpeechSynthesis charIndex accurately to words', () => {
  const sample = 'Hello friend. Welcome to Accessibility Copilot!';
  const { tokens, sentences } = tokenizeForSpeechHighlight(sample);
  assert.equal(sentences.length, 2);

  const idxHello = findWordIndexAtCharOffset(tokens, 0);
  assert.equal(tokens[idxHello]?.word, 'Hello');

  const welcomeOffset = sample.indexOf('Welcome');
  const idxWelcome = findWordIndexAtCharOffset(tokens, welcomeOffset);
  assert.equal(tokens[idxWelcome]?.word, 'Welcome');
  assert.equal(tokens[idxWelcome]?.sentenceIndex, 1);

  const copilotOffset = sample.indexOf('Copilot');
  const idxCopilot = findWordIndexAtCharOffset(tokens, copilotOffset + 2);
  assert.equal(tokens[idxCopilot]?.word, 'Copilot!');
});

test('CV spatial analyzer ranks nearby hazards ahead of distant objects and avoids invented metric distances', () => {
  const detections = analyzeDetectedObjects(
    [
      { label: 'book', score: 0.85, bbox: [500, 220, 40, 40] },
      { label: 'chair', score: 0.82, bbox: [240, 200, 220, 250] },
      { label: 'car', score: 0.91, bbox: [40, 120, 140, 120] },
      { label: 'bottle', score: 0.2, bbox: [10, 10, 20, 20] }, // below minConfidence
    ],
    640,
    480
  );

  assert.equal(detections.length, 3);
  // Chair directly in front & near or car hazard prioritized above distant book
  assert.notEqual(detections[0].label, 'book');
  const chair = detections.find((d) => d.label === 'chair');
  assert.equal(chair?.horizontal, 'front');
  assert.equal(chair?.proximity, 'near');

  const hinglish = buildSpokenCvSummary(detections, 'hinglish');
  assert.ok(hinglish.text.includes('kursi'));
  assert.ok(!/\b\d+\s*(meters?|metres?|feet|ft|m)\b/i.test(hinglish.text));
  assert.ok(hinglish.alerts.length >= 1);

  const sig1 = buildSceneSignature(detections);
  assert.equal(hasSceneChangedSignificantly(sig1, sig1, 2), false);
  assert.equal(hasSceneChangedSignificantly(sig1, 'EMPTY', 2), true);
});

test('Vision voice command parser handles Hindi, Hinglish, and English commands plus open-ended questions', () => {
  assert.equal(parseVisionVoiceCommand('Mere saamne kya hai?').type, 'quick_describe');
  assert.equal(parseVisionVoiceCommand('Aas paas kya ho raha hai?').type, 'explore');
  assert.equal(parseVisionVoiceCommand('Left side mein kya hai?').type, 'side_query');
  assert.equal(parseVisionVoiceCommand('Kya mere saamne koi obstacle hai?').type, 'safety_check');
  assert.equal(parseVisionVoiceCommand('Is board par kya likha hai?').type, 'read_text');
  assert.equal(parseVisionVoiceCommand('Dobara batao').type, 'repeat');
  assert.equal(parseVisionVoiceCommand('Ruk jao').type, 'stop_speaking');
  assert.equal(parseVisionVoiceCommand('Camera band karo').type, 'stop_camera');

  const openQ = parseVisionVoiceCommand('What color is the shirt the person is wearing?');
  assert.equal(openQ.type, 'ask_question');
});

test('Natural Hindi/Hinglish voice selector prefers hi-IN Indian voices and never silently mistakes US English for Hindi', () => {
  assert.equal(detectSpeechLocale('Aapke baayi taraf ek kursi rakhi hui hai', 'hinglish').targetLocale, 'hi-IN');
  assert.equal(detectSpeechLocale('नमस्ते, आपको कैसी मदद चाहिए?', 'english').targetLocale, 'hi-IN');

  const mixedVoices: VoiceLike[] = [
    { name: 'Samantha', lang: 'en-US', voiceURI: 'samantha' },
    { name: 'Google US English', lang: 'en-US', voiceURI: 'gus' },
    { name: 'Google हिन्दी', lang: 'hi-IN', voiceURI: 'ghi' },
    { name: 'Microsoft Neerja Online', lang: 'en-IN', voiceURI: 'neerja' },
  ];

  const pickedHi = selectBestVoice(mixedVoices, 'hinglish', 'Aapke saamne ek vyakti khada hai');
  assert.equal(pickedHi.voice?.voiceURI, 'ghi');
  assert.equal(pickedHi.hasNativeMatch, true);
  assert.equal(pickedHi.warningMessage, null);

  // When hi-IN is NOT installed, refuse to select en-US Samantha silently and emit honest notice
  const usOnlyVoices: VoiceLike[] = [
    { name: 'Samantha', lang: 'en-US', voiceURI: 'samantha' },
  ];
  const fallbackHi = selectBestVoice(usOnlyVoices, 'hindi', 'नमस्ते');
  assert.equal(fallbackHi.voice, null);
  assert.equal(fallbackHi.hasNativeMatch, false);
  assert.ok(fallbackHi.warningMessage && fallbackHi.warningMessage.includes('hi-IN'));

  const diag = inspectHindiVoiceSupport(mixedVoices);
  assert.equal(diag.hasHindiVoice, true);
  assert.equal(diag.recommendedHindiVoiceName, 'Google हिन्दी');
});

test('Hybrid TTS engine strategy routes to Gemini Neural TTS when native Hindi voice or browser voices are missing', () => {
  const withHindi: VoiceLike[] = [
    { name: 'Google हिन्दी', lang: 'hi-IN', voiceURI: 'ghi' },
    { name: 'Microsoft Neerja Online', lang: 'en-IN', voiceURI: 'neerja' },
  ];
  const usOnly: VoiceLike[] = [
    { name: 'Samantha', lang: 'en-US', voiceURI: 'samantha' },
  ];

  // Native hi-IN available -> use browser engine directly
  const hiBrowser = decideSpeechEngineStrategy({
    voices: withHindi,
    preferredLang: 'hindi',
    text: 'नमस्ते, मुझे पानी चाहिए।',
    browserSupported: true,
  });
  assert.equal(hiBrowser.primaryEngine, 'browser');
  assert.equal(hiBrowser.targetLocale, 'hi-IN');

  // Hindi requested without hi-IN voice -> use Gemini Neural TTS with honest notice
  const hiGemini = decideSpeechEngineStrategy({
    voices: usOnly,
    preferredLang: 'hindi',
    text: 'नमस्ते, मुझे पानी चाहिए।',
    browserSupported: true,
  });
  assert.equal(hiGemini.primaryEngine, 'gemini');
  assert.ok(hiGemini.voiceNotice && hiGemini.voiceNotice.toLowerCase().includes('gemini'));

  // Browser returns zero voices (e.g. headless / minimal Linux) -> use Gemini Neural TTS
  const emptyVoices = decideSpeechEngineStrategy({
    voices: [],
    preferredLang: 'english',
    text: 'Hello, welcome to Accessibility Copilot.',
    browserSupported: true,
  });
  assert.equal(emptyVoices.primaryEngine, 'gemini');

  // English with en-IN installed -> browser
  const enBrowser = decideSpeechEngineStrategy({
    voices: withHindi,
    preferredLang: 'english',
    text: 'Welcome to Accessibility Copilot.',
    browserSupported: true,
  });
  assert.equal(enBrowser.primaryEngine, 'browser');

  // Unsupported Web Speech API -> Gemini Neural TTS
  const unsupported = decideSpeechEngineStrategy({
    voices: withHindi,
    preferredLang: 'english',
    text: 'Hello world',
    browserSupported: false,
  });
  assert.equal(unsupported.primaryEngine, 'gemini');
});

test('Camera device utilities flag virtual/Phone Link cameras, prioritize physical webcams, and cycle deviceIds', () => {
  assert.equal(isLikelyVirtualCameraLabel('Windows Virtual Camera'), true);
  assert.equal(isLikelyVirtualCameraLabel('Phone Link Virtual Camera'), true);
  assert.equal(isLikelyVirtualCameraLabel('Link to Windows'), true);
  assert.equal(isLikelyVirtualCameraLabel('OBS Virtual Camera'), true);
  assert.equal(isLikelyVirtualCameraLabel('DroidCam Source 3'), true);
  assert.equal(isLikelyVirtualCameraLabel('Cross Device Camera'), true);
  assert.equal(isLikelyVirtualCameraLabel('Galaxy A54', true), true);
  assert.equal(isLikelyVirtualCameraLabel('Redmi Note 12', true), true);
  assert.equal(isLikelyVirtualCameraLabel('Integrated HD Webcam (04f2:b725)'), false);
  assert.equal(isLikelyVirtualCameraLabel('HP Wide Vision HD Camera'), false);
  assert.equal(isLikelyVirtualCameraLabel('FaceTime HD Camera'), false);
  assert.equal(isLikelyVirtualCameraLabel('Logitech C920 Pro'), false);
  assert.equal(isLikelyPhysicalWebcamLabel('HP Wide Vision HD Camera'), true);
  assert.equal(isLikelyPhysicalWebcamLabel('Lenovo EasyCamera'), true);

  const raw: CameraDeviceInfo[] = [
    { deviceId: 'virt-1', label: 'Phone Link', isVirtual: true },
    { deviceId: 'generic-1', label: 'Unknown Capture Device', isVirtual: false },
    { deviceId: 'phys-1', label: 'Integrated HD Webcam', isVirtual: false },
    { deviceId: 'virt-2', label: 'OBS Virtual Camera', isVirtual: true },
    { deviceId: 'phys-2', label: 'Logitech C920 Pro', isVirtual: false },
  ];

  const sorted = sortCameraDevices(raw);
  assert.deepEqual(
    sorted.map((d) => d.deviceId),
    ['phys-1', 'phys-2', 'generic-1', 'virt-1', 'virt-2']
  );

  assert.equal(getNextCameraDeviceId(sorted, 'phys-1'), 'phys-2');
  assert.equal(getNextCameraDeviceId(sorted, 'phys-2'), 'generic-1');
  assert.equal(getNextCameraDeviceId(sorted, 'virt-2'), 'phys-1');
  assert.equal(getNextCameraDeviceId(sorted, 'unknown-id'), 'phys-1');
  assert.equal(getNextCameraDeviceId([sorted[0]], 'phys-1'), null);
  assert.equal(getNextCameraDeviceId([], ''), null);
});

test('Placeholder frame detector identifies pure black-and-white Phone Link icon frames without false positives', () => {
  const pixelCount = 64 * 36;

  // 1) Simulated Phone Link disconnected icon: 90% pure black + 10% pure white monochrome strokes
  const placeholder = new Uint8ClampedArray(pixelCount * 4);
  for (let i = 0; i < pixelCount; i++) {
    const white = i < Math.floor(pixelCount * 0.1);
    const val = white ? 255 : 0;
    placeholder[i * 4] = val;
    placeholder[i * 4 + 1] = val;
    placeholder[i * 4 + 2] = val;
    placeholder[i * 4 + 3] = 255;
  }
  assert.equal(analyzeFrameForPlaceholder(placeholder), true);

  // 2) Normal colorful room / skin tone webcam frame
  const realScene = new Uint8ClampedArray(pixelCount * 4);
  for (let i = 0; i < pixelCount; i++) {
    realScene[i * 4] = 170;
    realScene[i * 4 + 1] = 128;
    realScene[i * 4 + 2] = 98;
    realScene[i * 4 + 3] = 255;
  }
  assert.equal(analyzeFrameForPlaceholder(realScene), false);

  // 3) Covered lens / dark room (no white icon strokes)
  const darkRoom = new Uint8ClampedArray(pixelCount * 4);
  for (let i = 0; i < pixelCount; i++) {
    darkRoom[i * 4] = 6;
    darkRoom[i * 4 + 1] = 5;
    darkRoom[i * 4 + 2] = 8;
    darkRoom[i * 4 + 3] = 255;
  }
  assert.equal(analyzeFrameForPlaceholder(darkRoom), false);
});

test('Gemini grounding metadata extractor deduplicates verified HTTP sources and rejects non-HTTP URIs', () => {
  const sampleResponse = {
    candidates: [
      {
        groundingMetadata: {
          webSearchQueries: ['Indian Sign Language dictionary', 'ISL accessibility'],
          groundingChunks: [
            { web: { title: 'ISLRTC Dictionary', uri: 'https://indiansignlanguage.org/' } },
            { web: { title: 'Duplicate ISLRTC', uri: 'https://indiansignlanguage.org/' } },
            { web: { title: 'Invalid JS Link', uri: 'javascript:alert(1)' } },
            { web: { title: 'WHO Accessibility', uri: 'https://www.who.int/health-topics/disability' } },
          ],
        },
      },
    ],
  };

  const parsed = extractGroundingMetadata(sampleResponse);
  assert.equal(parsed.sources.length, 2);
  assert.equal(parsed.sources[0].uri, 'https://indiansignlanguage.org/');
  assert.equal(parsed.sources[1].uri, 'https://www.who.int/health-topics/disability');
  assert.equal(parsed.searchQueries.length, 2);

  const empty = extractGroundingMetadata({});
  assert.equal(empty.sources.length, 0);
  assert.equal(empty.searchQueries.length, 0);
});

test('App language defaults to Hinglish and supports Hindi and English with full translation parity', () => {
  assert.equal(normalizeAppLanguage(undefined), 'hinglish');
  assert.equal(normalizeAppLanguage(null), 'hinglish');
  assert.equal(normalizeAppLanguage(''), 'hinglish');
  assert.equal(normalizeAppLanguage('hinglish'), 'hinglish');
  assert.equal(normalizeAppLanguage('hindi'), 'hindi');
  assert.equal(normalizeAppLanguage('english'), 'english');

  const hl = getUiStrings('hinglish');
  const hi = getUiStrings('hindi');
  const en = getUiStrings('english');

  assert.equal(getUiStrings(undefined).landing.heroTitle, hl.landing.heroTitle);
  assert.notEqual(hl.landing.heroTitle, hi.landing.heroTitle);
  assert.notEqual(hl.landing.heroTitle, en.landing.heroTitle);

  for (const lang of ['hindi', 'english'] as const) {
    assert.deepEqual(
      Object.keys(UI_TRANSLATIONS.hinglish).sort(),
      Object.keys(UI_TRANSLATIONS[lang]).sort()
    );
    assert.deepEqual(
      Object.keys(UI_TRANSLATIONS.hinglish.nav).sort(),
      Object.keys(UI_TRANSLATIONS[lang].nav).sort()
    );
    assert.deepEqual(
      Object.keys(UI_TRANSLATIONS.hinglish.settings).sort(),
      Object.keys(UI_TRANSLATIONS[lang].settings).sort()
    );
  }
  assert.ok(hl.settings.hinglishOption === 'Hinglish');
});

test('Startup voice assistant matches all 3 options cleanly in Hinglish, Hindi, and English', () => {
  assert.equal(STARTUP_ASSISTANT_OPTIONS.length, 3);

  // Option 1 -> Vision
  assert.equal(matchStartupVoiceOption('mujhe aas paas ki chize dekhni hai')?.route, '/vision');
  assert.equal(matchStartupVoiceOption('मुझे अपने आसपास की चीज़ें देखनी हैं')?.route, '/vision');
  assert.equal(matchStartupVoiceOption('pehla')?.route, '/vision');
  assert.equal(matchStartupVoiceOption('1')?.route, '/vision');
  assert.equal(matchStartupVoiceOption('I am blind and need help')?.route, '/vision');
  assert.equal(matchStartupVoiceOption('mujhe dekhne mein problem hai')?.route, '/vision');

  // Option 2 -> Hearing & Speech (Two-Way)
  assert.equal(matchStartupVoiceOption('mujhe sunne aur bolne me pareshani hai')?.route, '/two-way');
  assert.equal(matchStartupVoiceOption('सुनने और बोलने में परेशानी है')?.route, '/two-way');
  assert.equal(matchStartupVoiceOption('dusra')?.route, '/two-way');
  assert.equal(matchStartupVoiceOption('2')?.route, '/two-way');
  assert.equal(matchStartupVoiceOption('I am hard of hearing')?.route, '/two-way');
  assert.equal(matchStartupVoiceOption('mujhe sunne mein problem hai')?.route, '/two-way');

  // Option 3 -> Dyslexia (Reading)
  assert.equal(matchStartupVoiceOption('likhne aur samajhne me problem aati hai')?.route, '/reading');
  assert.equal(matchStartupVoiceOption('लिखने और समझने में समस्या है')?.route, '/reading');
  assert.equal(matchStartupVoiceOption('tisra')?.route, '/reading');
  assert.equal(matchStartupVoiceOption('3')?.route, '/reading');
  assert.equal(matchStartupVoiceOption('I need help reading')?.route, '/reading');

  // Unrecognized utterance does not redirect blindly
  assert.equal(matchStartupVoiceOption('kal ka mausam kaisa rahega'), null);
});

test('Startup voice greeting names all three assistance categories without speaking ordinal triggers', () => {
  assert.match(STARTUP_VOICE_PROMPT.hinglish, /blind|low vision/i);
  assert.match(STARTUP_VOICE_PROMPT.hinglish, /sunne|bolne/i);
  assert.match(STARTUP_VOICE_PROMPT.hinglish, /dyslexia|padhne/i);
  assert.doesNotMatch(STARTUP_VOICE_PROMPT.hinglish, /\b(pehla|dusra|teesra|teen)\b/i);

  assert.match(STARTUP_VOICE_PROMPT.hindi, /दृष्टिबाधित|कम दिखाई/);
  assert.match(STARTUP_VOICE_PROMPT.hindi, /सुनने|बोलने/);
  assert.match(STARTUP_VOICE_PROMPT.hindi, /डिस्लेक्सिया|पढ़ने/);
  assert.doesNotMatch(STARTUP_VOICE_PROMPT.hindi, /पहला|दूसरा|तीसरा/);

  assert.match(STARTUP_VOICE_PROMPT.english, /blind|low vision/i);
  assert.match(STARTUP_VOICE_PROMPT.english, /hearing|speech/i);
  assert.match(STARTUP_VOICE_PROMPT.english, /dyslexia|reading/i);
  assert.doesNotMatch(STARTUP_VOICE_PROMPT.english, /\b(one|two|three|first|second|third)\b/i);
});

test('Assistant echo filtering preserves distinct spoken preferences', () => {
  const prompt = STARTUP_VOICE_PROMPT.english;
  assert.equal(isAssistantSpeechEcho('blind', prompt), true);
  assert.equal(isAssistantSpeechEcho('Vision support can help', prompt), true);
  assert.equal(isAssistantSpeechEcho('I am blind and need help', prompt), false);
  assert.equal(isAssistantSpeechEcho('I need help reading', prompt), false);
  assert.equal(
    isAssistantSpeechEcho(
      'scan your surroundings',
      'You asked to scan your surroundings. Based on the scan: a chair is in front.'
    ),
    true
  );
  assert.equal(
    isAssistantSpeechEcho('what is this', 'A blue bottle is directly in front of you.'),
    false
  );
});

test('Vision voice command matcher and spoken report echo user request cleanly without emojis', () => {
  assert.equal(matchVisionVoiceCommand('scan karo', 'hinglish').type, 'scan');
  assert.equal(matchVisionVoiceCommand('Scan.', 'english').type, 'scan');
  assert.equal(matchVisionVoiceCommand('Please scan now!', 'english').type, 'scan');
  assert.equal(matchVisionVoiceCommand('scan this', 'english').type, 'scan');
  assert.equal(matchVisionVoiceCommand('scan this object', 'english').type, 'scan');
  assert.equal(matchVisionVoiceCommand('इसे स्कैन करो', 'hindi').type, 'scan');
  assert.equal(matchVisionVoiceCommand('mere saamne kya hai', 'hinglish').type, 'scan');
  assert.equal(matchVisionVoiceCommand('ye kya hai', 'hinglish').type, 'scan');
  assert.equal(matchVisionVoiceCommand('what is this?', 'english').type, 'scan');
  assert.equal(matchVisionVoiceCommand("what's in front of me", 'english').type, 'scan');
  assert.equal(matchVisionVoiceCommand('स्कैन करो', 'hindi').type, 'scan');
  assert.equal(matchVisionVoiceCommand('ये क्या है', 'hindi').type, 'scan');
  assert.equal(matchVisionVoiceCommand('मेरे सामने क्या है', 'hindi').type, 'scan');
  assert.equal(matchVisionVoiceCommand('dobara batao', 'hinglish').type, 'repeat');
  assert.equal(matchVisionVoiceCommand('ruk jao', 'hinglish').type, 'stop');

  const askIntent = matchVisionVoiceCommand('is bottle par kya likha hai', 'hinglish');
  assert.equal(askIntent.type, 'ask');
  if (askIntent.type === 'ask') {
    assert.equal(askIntent.question, 'is bottle par kya likha hai');
  }

  const report = buildVisionSpokenReport({
    userRequest: 'is bottle par kya likha hai',
    isSpecificQuestion: true,
    description: 'Saamne ek neeli paani ki bottle hai jis par Bisleri likha hai.',
    language: 'hinglish',
  });
  assert.ok(report.includes('is bottle par kya likha hai'));
  assert.ok(report.includes('Bisleri'));

  const generalReport = buildVisionSpokenReport({
    userRequest: 'Aas-paas ki cheezein scan karein',
    isSpecificQuestion: false,
    description: 'Saamne ek mez aur kursi hai.',
    language: 'hinglish',
  });
  assert.ok(generalReport.includes('aas-paas ki cheezein scan'));
  assert.ok(generalReport.includes('mez aur kursi'));
});


