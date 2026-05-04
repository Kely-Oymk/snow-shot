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

	const result = ollamaResponse.message?.content;
	appError("[translateTextOllama] result:", result);

	return result;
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
