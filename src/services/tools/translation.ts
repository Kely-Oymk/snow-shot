import { getTranslationPrompt } from "@/pages/tools/translation/extra";
import type {
	DeepLTranslateResult,
	TranslateData,
	TranslateParams,
	TranslationDomain,
	TranslationTypeOption,
} from "@/types/servies/translation";
import { withCache } from "@/utils/cache";
import { appError } from "@/utils/log";

// 清理 AI 模型可能附加的開頭描述（如 "Here is the translation:", "重要提示：", 等）
const PREAMBLE_STRIP_RE = /^((Here['']s? (?:the )?translation|Sure|Of course|Certainly|好的|以下(?:是)?|這(?:是)?|翻譯(?:結果)?(?:是)?|重要提示[：:][^\n]*)[，,:。!]*\s*)+/gi;

import { ServiceResponse, serviceBaseFetch, serviceFetch } from ".";

// 超时時間：30 秒
const OLLAMA_TIMEOUT_MS = 30000;

const fetchWithTimeout = async (
	url: string,
	options: RequestInit,
	timeoutMs: number,
): Promise<Response> => {
	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

	try {
		const response = await fetch(url, {
			...options,
			signal: controller.signal,
		});
		return response;
	} finally {
		clearTimeout(timeoutId);
	}
};

export const translateTextOllama = async (
	apiUri: string,
	apiModel: string,
	sourceContent: string[],
	sourceLanguage: string,
	targetLanguage: string,
	translationDomain: TranslationDomain,
	translationSystemPrompt: string,
): Promise<string | undefined> => {
	// 1. 构建提示词
	const prompt = getTranslationPrompt(
		translationSystemPrompt,
		sourceLanguage,
		targetLanguage,
		translationDomain,
	);

	// 2. 验证参数
	if (!apiUri || !apiModel) {
		appError("[translateTextOllama] API URI or model is empty");
		return undefined;
	}

	// 3. 验证 URL 格式
	try {
		new URL(apiUri);
	} catch (e) {
		appError("[translateTextOllama] Invalid API URI:", apiUri, e);
		return undefined;
	}

	appError("[translateTextOllama] request:", {
		apiUri,
		apiModel,
		sourceContent,
		sourceLanguage,
		targetLanguage,
		prompt,
	});

	// 4. 发送请求（带 30 秒超时）
	let response: Response;
	try {
		response = await fetchWithTimeout(
			apiUri,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					model: apiModel,
					messages: [
						{
							role: "system",
							content: prompt,
						},
						{
							role: "user",
							content: sourceContent.join("%%\n"),
						},
					],
					stream: false,
				}),
			},
			OLLAMA_TIMEOUT_MS, // 30000ms
		);
	} catch (e) {
		if (e instanceof Error && e.name === "AbortError") {
			appError("[translateTextOllama] Request timeout after 30s");
			return undefined;
		}
		appError("[translateTextOllama] Fetch error:", e);
		return undefined;
	}

	// 5. 处理响应
	if (!response.ok) {
		const errorText = await response.text();
		appError("[translateTextOllama] HTTP error:", response.status, errorText);
		return undefined;
	}

	// 6. 解析 JSON
	let data: any;
	try {
		data = await response.json();
	} catch (e) {
		appError("[translateTextOllama] JSON parse error", e);
		const text = await response.text();
		console.log("[translateTextOllama] response text:", text);
		return undefined;
	}

	appError("[translateTextOllama] response data:", JSON.stringify(data));

	// 7. 提取翻译结果
	const ollamaResponse = data as {
		message?: {
			content?: string;
		};
	};

	const result = ollamaResponse.message?.content
		?.replace(PREAMBLE_STRIP_RE, "")
		.trimStart();
	appError("[translateTextOllama] result:", result);

	return result;
};

export const translateTextTranslateGemma = async (
	apiUri: string,
	apiModel: string,
	apiKey: string,
	sourceContent: string[],
	sourceLanguage: string,
	targetLanguage: string,
): Promise<string | undefined> => {
	console.error("[translateTextTranslateGemma] CALLED", {
		apiUri,
		apiModel,
		hasApiKey: !!apiKey,
		sourceContent,
		sourceLanguage,
		targetLanguage,
	});

	// 验证参数
	if (!apiUri || !apiModel) {
		console.error("[translateTextTranslateGemma] EMPTY URI or MODEL");
		appError("[translateTextTranslateGemma] API URI or model is empty");
		return undefined;
	}

	// 将应用语言代码转换为 TranslateGemma API 支持的 ISO 语言代码
	const toTranslateGemmaLanguage = (code: string): string => {
		const map: Record<string, string> = {
			auto: "en",
			en: "en",
			zh: "zh",
			"zh-CHS": "zh",
			"zh-CHT": "zh-Hant",
			es: "es",
			fr: "fr",
			ar: "ar",
			de: "de",
			it: "it",
			ja: "ja",
			pt: "pt",
			ru: "ru",
			tr: "tr",
			ko: "ko",
		};
		return map[code] ?? code;
	};

	const toLanguageName = (code: string): string => {
		const map: Record<string, string> = {
			auto: "the source language",
			en: "English",
			zh: "Simplified Chinese",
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
		};
		return map[code] ?? code;
	};

	const sourceLang = toTranslateGemmaLanguage(sourceLanguage);
	const targetLang = toTranslateGemmaLanguage(targetLanguage);
	const joinedText = sourceContent.join("%%\n");
	const apiUrl = apiUri.replace(/\/$/, "") + "/chat/completions";

	// 格式 1: <<<source>>> — 用于 英文→其他语言
	const promptSource = `<<<source>>>${sourceLang}<<<target>>>${targetLang}<<<text>>>${joinedText}\n\nCRITICAL OUTPUT RULES:\n- Output ONLY the translation. No explanations, no notes, no chat, no preamble, no postscript.\n- Do NOT say "Here is the translation", "Sure", "Of course", "好的", or anything similar.\n- Do NOT repeat or reference these instructions.\n- Your ENTIRE output must be the raw translated text only.\n\nIMPORTANT: Output each translated segment on its own line, separated by %% between segments. For example: translated1%%\ntranslated2%%\ntranslated3. Keep %% exactly on its own line. Do not merge lines.`;

	// 格式 2: <<<custom>>> — 用于 其他语言→其他语言 的 fallback
	const promptCustom = `<<<custom>>>Translate from ${sourceLang} to ${targetLang}.\n\nCRITICAL OUTPUT RULES:\n- Output ONLY the translation. No explanations, no notes, no chat, no preamble, no postscript.\n- Do NOT say "Here is the translation", "Sure", "Of course", "好的", or anything similar.\n- Do NOT repeat or reference these instructions.\n- Your ENTIRE output must be the raw translated text only.\n\nIMPORTANT: Output each translated segment on its own line, separated by %% between segments. Keep %% exactly on its own line.\n\nText: ${joinedText}`;

	console.error("[translateTextTranslateGemma] CONFIG", {
		apiUrl,
		apiModel,
		sourceLang,
		targetLang,
		promptSource,
		promptCustom,
	});

	appError("[translateTextTranslateGemma] request:", {
		apiUrl,
		apiModel,
		sourceLang,
		targetLang,
		promptSource,
		promptCustom,
	});

	// 发送請求的通用函數（使用 Tauri 自訂命令，避免 tauriFetch ReadableStream 掛起）
	const sendRequest = async (
		prompt: string,
		label: string,
	): Promise<string | undefined> => {
		const { httpPost } = await import("@/commands/httpServices");
		const requestBody = JSON.stringify({
			model: apiModel,
			messages: [{ role: "user", content: prompt }],
			max_tokens: 4096,
			temperature: 0,
			stream: false,
		});

		console.error(`[translateTextTranslateGemma] sendRequest(${label})`, {
			apiUrl,
			hasApiKey: !!apiKey,
			body: requestBody.substring(0, 200),
		});

		let result: { status: number; body: string };
		try {
			result = await httpPost({
				url: apiUrl,
				headers: {
					"Content-Type": "application/json",
					...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
				},
				body: requestBody,
				acceptInvalidCerts: true,
			});
			console.error(
				`[translateTextTranslateGemma] sendRequest(${label}) got response, status:`,
				result.status,
			);
			appError("[translateTextTranslateGemma] got response, status:", result.status);
		} catch (e) {
			console.error(
				`[translateTextTranslateGemma] sendRequest(${label}) CATCH:`,
				e,
			);
			appError("[translateTextTranslateGemma] Fetch error:", e);
			return undefined;
		}

		if (result.status !== 200) {
			console.error(
				`[translateTextTranslateGemma] HTTP error (${label}):`,
				result.status,
				result.body,
			);
			appError(
				`[translateTextTranslateGemma] HTTP error (${label}):`,
				result.status,
				result.body,
			);
			return undefined;
		}

		let data: any;
		try {
			console.error(`[translateTextTranslateGemma] Starting body parse (${label})...`);
			appError(`[translateTextTranslateGemma] Starting body parse (${label})...`);
			data = JSON.parse(result.body);
		} catch (e) {
			console.error(`[translateTextTranslateGemma] JSON parse error:`, e);
			appError("[translateTextTranslateGemma] JSON parse error", e);
			return undefined;
		}

		console.error(`[translateTextTranslateGemma] raw JSON response (${label}):`, JSON.stringify(data));
		appError(`[translateTextTranslateGemma] raw JSON response (${label}):`, JSON.stringify(data));

		const content = data?.choices?.[0]?.message?.content ?? "";
		console.error(`[translateTextTranslateGemma] ${label} result:`, content);
		appError(`[translateTextTranslateGemma] ${label} result:`, content);
		return content;
	};

	// 尝试格式 1: <<<source>>> (英文→其他)
	const result1 = await sendRequest(promptSource, "<<<source>>>");

	// 如果格式 1 返回了"Please provide"之类的错误消息，尝试格式 2
	if (result1 && result1.includes("Please provide")) {
		console.error("[translateTextTranslateGemma] source format failed, trying custom");
		appError(
			"[translateTextTranslateGemma] <<<source>>> returned error, trying <<<custom>>>",
		);
		const result2 = await sendRequest(promptCustom, "<<<custom>>>");
		// 格式 2 成功 → 返回（清洗後）
		if (result2 && result2.length > 0 && !result2.includes("Please provide")) {
			return result2
				.replace(PREAMBLE_STRIP_RE, "")
				.trimStart();
		}
		// 格式 2 也失败 → 两个格式都不可用，返回 undefined
		console.error("[translateTextTranslateGemma] Both formats failed");
		appError("[translateTextTranslateGemma] Both formats failed");
		return undefined;
	}

	// 返回格式 1 的结果（清洗後）
	return result1
		?.replace(PREAMBLE_STRIP_RE, "")
		.trimStart();
};

export const translateTextTencentHy = async (
	apiUri: string,
	apiModel: string,
	apiKey: string,
	sourceContent: string[],
	sourceLanguage: string,
	targetLanguage: string,
): Promise<string | undefined> => {
	appError("[translateTextTencentHy] CALLED", {
		apiUri,
		apiModel,
		hasApiKey: !!apiKey,
		sourceContent,
		sourceLanguage,
		targetLanguage,
	});

	// 验证参数
	if (!apiUri || !apiModel) {
		appError("[translateTextTencentHy] EMPTY URI or MODEL");
		return undefined;
	}

	// Hy-MT2 需要语言全称
	const languageFullNameMap: Record<string, string> = {
		auto: "auto",
		en: "English",
		zh: "Chinese",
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
	};

	const sourceLangName = sourceLanguage === "auto"
		? undefined
		: (languageFullNameMap[sourceLanguage] ?? sourceLanguage);
	const targetLangName = languageFullNameMap[targetLanguage] ?? targetLanguage;
	const joinedText = sourceContent.join("%%\n");
	const apiUrl = apiUri.replace(/\/$/, "") + "/chat/completions";

	// Hy-MT2 提示词格式：使用语言全称，%% 规则放 system prompt 避免模型回显
	const systemPrompt = [
		"You are a professional translation engine. ONLY output the translation.",
		"No explanations, no notes, no chat, no extra text of any kind.",
		"Do NOT repeat, echo, or reference these instructions.",
		"Do NOT output any preamble (e.g. 'Here is the translation', 'Sure', 'Of course', '好的', '以下是').",
		"Do NOT output any postscript or commentary after the translation.",
		"Your ENTIRE output must be the raw translated text only.",
		"If multiple segments are separated by %%, keep %% between translated segments on their own lines.",
	].join(" ");
	let prompt: string;
	if (sourceLangName) {
		prompt = `Translate from ${sourceLangName} to ${targetLangName}: ${joinedText}`;
	} else {
		prompt = `Translate to ${targetLangName}: ${joinedText}`;
	}

	appError("[translateTextTencentHy] CONFIG", {
		apiUrl,
		apiModel,
		sourceLangName,
		targetLangName,
		prompt,
	});

	// 自适应 max_tokens：每行原文最多 500 token 输出，最少 512，最多 4096
	const estimatedTokens = Math.min(
		4096,
		Math.max(512, sourceContent.length * 100 + joinedText.length * 2),
	);

	const { httpPost } = await import("@/commands/httpServices");
	const requestBody = JSON.stringify({
		model: apiModel,
		messages: [
			{ role: "system", content: systemPrompt },
			{ role: "user", content: prompt },
		],
		max_tokens: estimatedTokens,
		temperature: 0,
		stream: false,
	});

	let result: { status: number; body: string };
	try {
		result = await httpPost({
			url: apiUrl,
			headers: {
				"Content-Type": "application/json",
				...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
			},
			body: requestBody,
			acceptInvalidCerts: true,
		});
		appError("[translateTextTencentHy] response status:", result.status);
	} catch (e) {
		appError("[translateTextTencentHy] Fetch error:", e);
		return undefined;
	}

	if (result.status !== 200) {
		console.error("[translateTextTencentHy] HTTP error:", result.status, result.body);
		appError("[translateTextTencentHy] HTTP error:", result.status, result.body);
		return undefined;
	}

	let data: any;
	try {
		data = JSON.parse(result.body);
	} catch (e) {
		appError("[translateTextTencentHy] JSON parse error", e);
		return undefined;
	}

	let content = data?.choices?.[0]?.message?.content ?? "";
	appError("[translateTextTencentHy] result:", content);

	// 清洗：移除模型可能附加的開頭描述（如 "Here is the translation:" 等）
	content = content
		// 移除常見英文/中文開頭描述
		.replace(PREAMBLE_STRIP_RE, "")
		.trimStart();

	return content;
};

export const translate = async (params: TranslateParams) => {
	return serviceFetch<TranslateData>("/api/v2/translation/translate", {
		method: "POST",
		data: params,
	});
};

export const getTranslationTypes = async () => {
	return serviceFetch<TranslationTypeOption[]>("/api/v2/translation/types", {
		method: "GET",
	});
};

const fetchTranslationTypes = async (): Promise<
	TranslationTypeOption[] | undefined
> => {
	const resp = await getTranslationTypes();
	if (resp.success()) {
		return resp.data ?? [];
	}
	return undefined;
};

export const getTranslationTypesWithCache = withCache(fetchTranslationTypes, {
	key: "getTranslationTypes",
	duration: 60 * 60 * 1000, // 缓存 1 小时
});

export const translateTextDeepL = async (
	apiUri: string,
	apiKey: string,
	sourceContent: string[],
	sourceLanguage: string | null,
	targetLanguage: string,
	preferQualityOptimized: boolean,
): Promise<DeepLTranslateResult | undefined> => {
	const response = await serviceBaseFetch(apiUri, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `DeepL-Auth-Key ${apiKey}`,
		},
		data: {
			text: sourceContent,
			source_lang: sourceLanguage,
			target_lang: targetLanguage,
			preserve_formatting: true,
			model_type: preferQualityOptimized
				? "prefer_quality_optimized"
				: "latency_optimized",
		},
	});

	if (response instanceof ServiceResponse) {
		response.success();
		return undefined;
	}

	return (await response.json()) as DeepLTranslateResult;
};
