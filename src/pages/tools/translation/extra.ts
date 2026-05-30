import {
	SOURCE_LANGUAGE_ENV_VARIABLE,
	TARGET_LANGUAGE_ENV_VARIABLE,
	TRANSLATION_DOMAIN_ENV_VARIABLE,
} from "@/constants/components/translation";

const languageCodeToName: Record<string, string> = {
	en: "English",
	"zh-CHS": "Simplified Chinese",
	"zh-CHT": "Traditional Chinese",
	es: "Spanish",
	fr: "French",
	ar: "Arabic",
	de: "German",
	it: "Italian",
	ja: "Japanese",
	pt: "Portuguese",
	ru: "Russian",
	tr: "Turkish",
	ko: "Korean",
	auto: "the original language",
};

export const getTranslationPrompt = (
	chatPrompt: string,
	sourceLanguage: string,
	targetLanguage: string,
	translationDomain: string,
) => {
	const displaySourceLanguage =
		languageCodeToName[sourceLanguage] ?? sourceLanguage;
	const displayTargetLanguage =
		languageCodeToName[targetLanguage] ?? targetLanguage;
	return chatPrompt
		.replaceAll(SOURCE_LANGUAGE_ENV_VARIABLE, displaySourceLanguage)
		.replaceAll(TARGET_LANGUAGE_ENV_VARIABLE, displayTargetLanguage)
		.replaceAll(TRANSLATION_DOMAIN_ENV_VARIABLE, translationDomain);
};
