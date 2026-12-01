import type { SpokenLanguage } from '../types/platform';

export type StartupOptionId = 'vision' | 'hearing_speech' | 'dyslexia';

export interface StartupAssistantOption {
  id: StartupOptionId;
  number: 1 | 2 | 3;
  route: '/vision' | '/two-way' | '/reading';
  title: Record<SpokenLanguage, string>;
  question: Record<SpokenLanguage, string>;
  actionLabel: Record<SpokenLanguage, string>;
  confirmation: Record<SpokenLanguage, string>;
}

export const STARTUP_ASSISTANT_OPTIONS: StartupAssistantOption[] = [
  {
    id: 'vision',
    number: 1,
    route: '/vision',
    title: {
      hinglish: 'Blind ya Low Vision ke liye Aas-Paas ki Jaankari',
      hindi: 'दृष्टिबाधित या कम दृष्टि वालों के लिए आसपास की जानकारी',
      english: 'Blind or Low-Vision Assistance',
    },
    question: {
      hinglish:
        'Kya aap blind hain ya aapko kam dikhai deta hai, aur aas-paas ki cheezein samajhne mein madad chahiye?',
      hindi:
        'क्या आप दृष्टिबाधित हैं या आपको कम दिखाई देता है, और आसपास की चीज़ें समझने में मदद चाहिए?',
      english:
        'Are you blind or do you have low vision and need help understanding what is around you?',
    },
    actionLabel: {
      hinglish: 'Vision Camera Kholein',
      hindi: 'विज़न कैमरा खोलें',
      english: 'Open Vision Camera',
    },
    confirmation: {
      hinglish: 'Theek hai, Vision tab khol raha hoon.',
      hindi: 'ठीक है, विज़न टैब खोल रहा हूँ।',
      english: 'Okay, opening the Vision tab now.',
    },
  },
  {
    id: 'hearing_speech',
    number: 2,
    route: '/two-way',
    title: {
      hinglish: 'Sunne ya Bolne mein Madad',
      hindi: 'सुनने या बोलने में सहायता',
      english: 'Hearing or Speaking Support',
    },
    question: {
      hinglish: 'Kya aapko sunne mein dikkat hai ya bolne mein madad chahiye?',
      hindi: 'क्या आपको सुनने में कठिनाई है या बोलने में मदद चाहिए?',
      english: 'Do you have difficulty hearing or need help communicating by speech?',
    },
    actionLabel: {
      hinglish: 'Two-Way Sign & Voice Kholein',
      hindi: 'दो-तरफा साइन और आवाज़ खोलें',
      english: 'Open Two-Way Sign & Voice',
    },
    confirmation: {
      hinglish: 'Theek hai, Sunne aur Bolne ki sahayata ke liye Two-Way Communication khol raha hoon.',
      hindi: 'ठीक है, सुनने और बोलने की सहायता के लिए दो-तरफा संवाद खोल रहा हूँ।',
      english: 'Okay, opening Two-Way Sign and Voice Communication.',
    },
  },
  {
    id: 'dyslexia',
    number: 3,
    route: '/reading',
    title: {
      hinglish: 'Dyslexia aur Padhne-Samajhne mein Madad',
      hindi: 'डिस्लेक्सिया और पढ़ने-समझने में सहायता',
      english: 'Dyslexia and Reading Support',
    },
    question: {
      hinglish:
        'Kya dyslexia ki wajah se padhne, likhne ya samajhne mein dikkat hoti hai?',
      hindi:
        'क्या डिस्लेक्सिया के कारण पढ़ने, लिखने या समझने में कठिनाई होती है?',
      english:
        'Do you have dyslexia or need help reading, writing, or understanding text?',
    },
    actionLabel: {
      hinglish: 'Reading & Dyslexia Support Kholein',
      hindi: 'पठन और डिस्लेक्सिया सहायता खोलें',
      english: 'Open Reading & Dyslexia Support',
    },
    confirmation: {
      hinglish: 'Theek hai, Likhne aur Samajhne mein madad ke liye Reading Assistant khol raha hoon.',
      hindi: 'ठीक है, लिखने और समझने में मदद के लिए पठन सहायक खोल रहा हूँ।',
      english: 'Okay, opening the Reading and Dyslexia Assistant.',
    },
  },
];

export const STARTUP_VOICE_PROMPT: Record<SpokenLanguage, string> = {
  hinglish:
    'Namaste! Accessibility Copilot mein aapka swagat hai. Agar aap blind hain ya aapko kam dikhai deta hai aur aas-paas ki cheezein samajhne mein madad chahiye, toh Vision support aapki madad karega. Agar aapko sunne mein dikkat hai ya bolne mein madad chahiye, toh communication support available hai. Agar dyslexia ki wajah se padhne, likhne ya samajhne mein dikkat hoti hai, toh Reading support madad karega. Aap apni zarurat bolkar bata sakte hain ya neeche diye gaye options mein se chun sakte hain.',
  hindi:
    'नमस्ते! एक्सेसिबिलिटी कोपायलट में आपका स्वागत है। अगर आप दृष्टिबाधित हैं या आपको कम दिखाई देता है और आसपास की चीज़ें समझने में मदद चाहिए, तो विज़न सहायता आपके काम आएगी। अगर आपको सुनने में कठिनाई है या बोलने में मदद चाहिए, तो संवाद सहायता उपलब्ध है। अगर डिस्लेक्सिया के कारण पढ़ने, लिखने या समझने में कठिनाई होती है, तो पठन सहायता आपके काम आएगी। आप बोलकर अपनी ज़रूरत बता सकते हैं या नीचे दिए गए विकल्पों में से चुन सकते हैं।',
  english:
    'Hello! Welcome to Accessibility Copilot. Vision support can help if you are blind or have low vision and want to understand what is around you. Communication support can help if you have difficulty hearing or need help with speech. Reading support can help if you have dyslexia or difficulty reading, writing, or understanding text. You can speak your need or choose from the options shown below.',
};

export function isAssistantSpeechEcho(
  heardText: string,
  spokenText: string
): boolean {
  const normalize = (text: string) =>
    text
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  const heard = normalize(heardText);
  const spoken = normalize(spokenText);
  return Boolean(heard && spoken && ` ${spoken} `.includes(` ${heard} `));
}

export const VISION_ENTRY_PROMPTS = {
  cameraReady: {
    hinglish:
      'Camera chalu hai. Jis cheez ko samajhna hai use camera ke saamne rakhein. Meri baat ke baad scan karo boliye.',
    hindi:
      'कैमरा चालू है। जिस चीज़ को समझना है उसे कैमरे के सामने रखें। मेरी बात के बाद स्कैन करो कहें।',
    english:
      'The camera is ready. Point it at something you want to understand. After I finish speaking, say scan.',
  } as Record<SpokenLanguage, string>,
  cameraObjectDetected: {
    hinglish:
      'Camera mein ek object dikh raha hai. Agar iska description chahiye, meri baat ke baad scan karo boliye.',
    hindi:
      'कैमरे में एक चीज़ दिखाई दे रही है। इसका विवरण पाने के लिए मेरी बात के बाद स्कैन करो कहें।',
    english:
      'I can see an object in the camera. To hear its description, say scan after I finish speaking.',
  } as Record<SpokenLanguage, string>,
  cameraNoObjectDetected: {
    hinglish:
      'Abhi camera mein koi saaf object nahi dikh raha. Kisi cheez ko camera ke saamne rakhein; meri baat ke baad scan karo boliye.',
    hindi:
      'अभी कैमरे में कोई साफ़ चीज़ दिखाई नहीं दे रही। किसी चीज़ को कैमरे के सामने रखें, फिर मेरी बात के बाद स्कैन करो कहें।',
    english:
      'I cannot see a clear object yet. Point the camera at something, then say scan after I finish speaking.',
  } as Record<SpokenLanguage, string>,
  cameraUnavailable: {
    hinglish:
      'Camera access nahi mila. Aap Photo Upload button se photo chunein ya Retry Camera dabayein.',
    hindi:
      'कैमरा एक्सेस नहीं मिला। आप फोटो अपलोड बटन से फोटो चुनें या कैमरा पुनः प्रयास करें दबाएं।',
    english:
      'Camera access is unavailable. You can upload a photo to scan or tap Retry Camera.',
  } as Record<SpokenLanguage, string>,
};

const STARTUP_MATCH_RULES: Array<{
  id: StartupOptionId;
  keywords: string[];
}> = [
  {
    id: 'vision',
    keywords: [
      'aas paas',
      'aas-paas',
      'aaspaas',
      'dekhni',
      'dekhna',
      'dekhne',
      'chize dekh',
      'cheezein dekh',
      'cheeze dekh',
      'chije dekh',
      'dikhai',
      'camera',
      'vision',
      'vision help',
      'visual help',
      'scan',
      'blind',
      'low vision',
      'cant see',
      "can't see",
      'cannot see',
      'hard to see',
      'see clearly',
      'see around',
      'look around',
      'see what is around',
      'things around',
      'what is around me',
      'surroundings',
      'pehla',
      'pehle',
      'first',
      'option 1',
      'number 1',
      'ek number',
      'आसपास',
      'आस-पास',
      'देखनी',
      'देखना',
      'दिखाई',
      'कैमरा',
      'विज़न',
      'स्कैन',
      'पहला',
    ],
  },
  {
    id: 'hearing_speech',
    keywords: [
      'sunne',
      'sunna',
      'sunai',
      'bolne',
      'bolna',
      'bol nahi',
      'sun nahi',
      'sunne aur bolne',
      'pareshani',
      'deaf',
      'hearing',
      'hard of hearing',
      'hearing problem',
      'hearing difficulty',
      'sign language',
      'sign',
      'two way',
      'two-way',
      'speech',
      'speaking',
      'cannot hear',
      'cannot speak',
      "can't hear",
      'cant hear',
      'need sign',
      'communication help',
      'mute',
      'dusra',
      'doosra',
      'second',
      'option 2',
      'number 2',
      'do number',
      'सुनने',
      'सुनाई',
      'बोलने',
      'परेशानी',
      'बधिर',
      'साइन',
      'दूसरा',
    ],
  },
  {
    id: 'dyslexia',
    keywords: [
      'likhne',
      'likhna',
      'samajhne',
      'samajhna',
      'likhne aur samajhne',
      'padhne',
      'padhna',
      'dyslexia',
      'dyslexic',
      'reading',
      'read',
      'writing',
      'write',
      'understand',
      'understanding',
      'reading help',
      'writing help',
      'text problem',
      'tisra',
      'teesra',
      'third',
      'option 3',
      'number 3',
      'teen number',
      'लिखने',
      'समझने',
      'पढ़ने',
      'डिस्लेक्सिया',
      'तीसरा',
    ],
  },
];

/**
 * Matches a spoken or typed user response to one of the 3 core startup assistant options.
 */
export function matchStartupVoiceOption(utterance: string): StartupAssistantOption | null {
  const clean = utterance.trim().toLowerCase();
  if (!clean) return null;

  // Handle single-digit or exact number responses cleanly
  if (/^(1|one|ek|एक)$/i.test(clean)) {
    return STARTUP_ASSISTANT_OPTIONS[0];
  }
  if (/^(2|two|do|दो)$/i.test(clean)) {
    return STARTUP_ASSISTANT_OPTIONS[1];
  }
  if (/^(3|three|teen|तीन)$/i.test(clean)) {
    return STARTUP_ASSISTANT_OPTIONS[2];
  }

  let bestId: StartupOptionId | null = null;
  let bestScore = 0;

  for (const rule of STARTUP_MATCH_RULES) {
    let score = 0;
    for (const kw of rule.keywords) {
      if (clean.includes(kw)) {
        score += kw.includes(' ') ? 3 : 2;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestId = rule.id;
    }
  }

  if (!bestId || bestScore === 0) return null;
  return STARTUP_ASSISTANT_OPTIONS.find((opt) => opt.id === bestId) ?? null;
}

export type SimpleVisionVoiceIntent =
  | { type: 'scan'; requestLabel: string }
  | { type: 'ask'; question: string }
  | { type: 'repeat' }
  | { type: 'stop' };

/**
 * Interprets spoken input inside the Vision tab into a scan, specific question, repeat, or stop action.
 */
export function matchVisionVoiceCommand(
  utterance: string,
  language: SpokenLanguage
): SimpleVisionVoiceIntent {
  const clean = utterance.trim();
  const lower = clean
    .normalize('NFKC')
    .replace(/[.,!?;:"“”'’]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  if (
    /\b(stop|ruk|ruko|band|chup|silence|quiet)\b/i.test(lower) ||
    lower.includes('रुक') ||
    lower.includes('बंद') ||
    lower.includes('चुप')
  ) {
    return { type: 'stop' };
  }

  if (
    /\b(repeat|dobara|phir se batao|again|once more)\b/i.test(lower) ||
    lower.includes('दोबारा') ||
    lower.includes('फिर से बताओ')
  ) {
    return { type: 'repeat' };
  }

  // Generic scan commands -> full surroundings scan
  const isGenericScan =
    /^(please )?(scan|scan karo|scan karein|scan now|scan surroundings|scan the surroundings|scan (this|that|it|the object|the item|this object|this item)|describe|aas paas kya hai|mere saamne kya hai|saamne kya hai|ye kya hai|yeh kya hai|kya hai|what is around me|what is in front of me|what s in front of me|what is this|what s this|what is that|what s that|what am i looking at|what do you see|tell me what you see|dekho|batao)$/i.test(
      lower
    ) ||
    /^(स्कैन|स्कैन करो|स्कैन करें|इसे स्कैन करो|इसको स्कैन करो|मेरे सामने क्या है|सामने क्या है|आसपास क्या है|ये क्या है|यह क्या है|ये क्या चीज़ है|यह क्या चीज़ है)$/.test(
      lower
    );

  if (isGenericScan || (!clean && true)) {
    const defaultLabel: Record<SpokenLanguage, string> = {
      hinglish: 'Aas-paas ki cheezein scan karein',
      hindi: 'आसपास की चीज़ें स्कैन करें',
      english: 'Scan surroundings',
    };
    return {
      type: 'scan',
      requestLabel: clean || defaultLabel[language],
    };
  }

  return {
    type: 'ask',
    question: clean,
  };
}

/**
 * Builds the spoken voice report after a Vision scan:
 * First echoes what the user asked/requested to scan, then reads the accurate scan result aloud.
 */
export function buildVisionSpokenReport(params: {
  userRequest: string;
  isSpecificQuestion: boolean;
  description: string;
  language: SpokenLanguage;
}): string {
  const cleanDesc = params.description.trim();
  const cleanReq = params.userRequest.trim();

  if (!cleanDesc) return '';

  if (params.isSpecificQuestion && cleanReq) {
    if (params.language === 'hindi') {
      return `आपने पूछा था: ${cleanReq}। स्कैन के अनुसार: ${cleanDesc}`;
    }
    if (params.language === 'english') {
      return `You asked: ${cleanReq}. Based on the scan: ${cleanDesc}`;
    }
    return `Aapne poocha tha: ${cleanReq}. Scan ke hisaab se: ${cleanDesc}`;
  }

  if (params.language === 'hindi') {
    return `आपने आसपास की चीज़ें स्कैन करने को कहा था। स्कैन के अनुसार: ${cleanDesc}`;
  }
  if (params.language === 'english') {
    return `You asked to scan your surroundings. Based on the scan: ${cleanDesc}`;
  }
  return `Aapne aas-paas ki cheezein scan karne ko kaha tha. Scan ke hisaab se: ${cleanDesc}`;
}
