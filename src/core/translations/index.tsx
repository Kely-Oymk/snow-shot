import { trim } from "es-toolkit";
import OpenAI from "openai";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { useIntl } from "react-intl";
import { defaultTranslationPrompt } from "@/constants/components/translation";
import { AntdContext } from "@/contexts/antdContext";
import { AppSettingsActionContext } from "@/contexts/appSettingsActionContext";
import { useAppSettingsLoad } from "@/hooks/useAppSettingsLoad";
import { useStateRef } from "@/hooks/useStateRef";
import {
	convertLanguageCodeToDeepLSourceLanguageCode,
	convertLanguageCodeToDeepLTargetLanguageCode,
} from "@/pages/settings/functionSettings/extra";
import { CUSTOM_MODEL_PREFIX } from "@/pages/tools/chat/page";
import { getTranslationPrompt } from "@/pages/tools/translation/extra";
import { appFetch, getUrl } from "@/services/tools";
import { type ChatModel, getChatModelsWithCache } from "@/services/tools/chat";
import {
	getTranslationTypesWithCache,
	translateTextDeepL,
	translateTextOllama,
	translateTextTranslateGemma,
	translateTextTencentHy,
} from "@/services/tools/translation";
import {
	type AppSettingsData,
	AppSettingsGroup,
	type ChatApiConfig,
	type TranslationApiConfig,
	TranslationApiType,
} from "@/types/appSettings";
import {
	type DeepLTranslateResult,
	TranslationDomain,
	TranslationType,
	type TranslationTypeOption,
} from "@/types/servies/translation";
import { appError } from "@/utils/log";

export type TranslationServiceConfig = (
	| TranslationTypeOption
	| {
			name: string;
			type: string;
			apiConfig: ChatApiConfig;
	  }
	| {
			name: string;
			type: TranslationApiType;
			translationApiConfig: TranslationApiConfig;
	  }
) & {
	isOfficial: boolean;
};

export const useTranslationRequest = (options?: {
	/// 配置从 Cache 中加载
	enableCacheConfig?: boolean;
	onComplete?: (result: { content: string }[], requestId?: number) => void;
	onDeltaContent?: (deltaContent: string) => void;
	/// 懒加载
	lazyLoad?: boolean;
}) => {
	const intl = useIntl();
	const { message } = useContext(AntdContext);

	// 翻译领域
	const [translationDomain, setTranslationDomain, translationDomainRef] =
		useStateRef<TranslationDomain>(TranslationDomain.General);
	// 翻译类型
	const [translationType, setTranslationType, translationTypeRef] = useStateRef<
		TranslationType | string
	>(TranslationType.Youdao);
	// 源语言
	const [sourceLanguage, setSourceLanguage, sourceLanguageRef] =
		useStateRef<string>("auto");
	// 目标语言
	const [targetLanguage, setTargetLanguage, targetLanguageRef] =
		useStateRef<string>("zh-CHS");

	// 用户自定义的 AI 对话配置
	const [chatApiConfigList, setChatApiConfigList] = useState<
		ChatApiConfig[] | undefined
	>(undefined);
	/// 用户自定义的翻译 API 配置
	const [translationApiConfigList, setTranslationApiConfigList] = useState<
		TranslationApiConfig[] | undefined
	>(undefined);
	// Snow Shot 自带的
	const [
		officialTranslationTypes,
		setOfficialTranslationTypes,
		officialTranslationTypesRef,
	] = useStateRef<TranslationTypeOption[] | undefined>(undefined);
	const [officialChatModels, setOfficialChatModels, officialChatModelsRef] =
		useStateRef<ChatModel[] | undefined>(undefined);
	const [chatConfig, setChatConfig] =
		useState<AppSettingsData[AppSettingsGroup.SystemChat]>();
	const [translationConfig, setTranslationConfig] =
		useState<AppSettingsData[AppSettingsGroup.FunctionTranslation]>();

	useAppSettingsLoad(
		useCallback(
			(settings: AppSettingsData) => {
				if (options?.enableCacheConfig) {
					setTranslationDomain(
						settings[AppSettingsGroup.FunctionTranslationCache]
							.cacheTranslationDomain,
					);
					setTranslationType(
						settings[AppSettingsGroup.FunctionTranslationCache]
							.cacheTranslationType,
					);
					setSourceLanguage(
						settings[AppSettingsGroup.FunctionTranslationCache]
							.cacheSourceLanguage,
					);
					setTargetLanguage(
						settings[AppSettingsGroup.FunctionTranslationCache]
							.cacheTargetLanguage,
					);
				} else {
					setTranslationDomain(
						settings[AppSettingsGroup.FunctionTranslation].translationDomain,
					);
					setTranslationType(
						settings[AppSettingsGroup.FunctionTranslation].translationType,
					);
					setSourceLanguage(
						settings[AppSettingsGroup.FunctionTranslation].sourceLanguage,
					);
					setTargetLanguage(
						settings[AppSettingsGroup.FunctionTranslation].targetLanguage,
					);
				}

				setChatApiConfigList(
					settings[AppSettingsGroup.FunctionChat].chatApiConfigList,
				);
				setTranslationApiConfigList(
					settings[AppSettingsGroup.FunctionTranslation]
						.translationApiConfigList,
				);

				setChatConfig(settings[AppSettingsGroup.SystemChat]);
				setTranslationConfig(settings[AppSettingsGroup.FunctionTranslation]);
			},
			[
				setSourceLanguage,
				setTargetLanguage,
				setTranslationDomain,
				setTranslationType,
				options?.enableCacheConfig,
			],
		),
		true,
	);
	const { updateAppSettings } = useContext(AppSettingsActionContext);

	const reloadOnlineConfigsPromiseRef = useRef<
		Promise<[undefined, undefined]> | undefined
	>(undefined);
	const reloadOnlineConfigs = useCallback(async () => {
		if (officialTranslationTypesRef.current && officialChatModelsRef.current) {
			return;
		}

		const promise = Promise.all([
			getTranslationTypesWithCache().then((res) => {
				setOfficialTranslationTypes(res ?? []);
				return undefined;
			}),
			getChatModelsWithCache().then((res) => {
				setOfficialChatModels(res ?? []);
				return undefined;
			}),
		]);
		reloadOnlineConfigsPromiseRef.current = promise;
		await promise;
	}, [
		setOfficialChatModels,
		setOfficialTranslationTypes,
		officialChatModelsRef,
		officialTranslationTypesRef,
	]);

	useEffect(() => {
		if (options?.lazyLoad) {
			return;
		}

		reloadOnlineConfigs();
	}, [reloadOnlineConfigs, options?.lazyLoad]);

	const [
		supportedTranslationTypes,
		setSupportedTranslationTypes,
		supportedTranslationTypesRef,
	] = useStateRef<TranslationServiceConfig[]>([]);

	const getTranslationApiConfigTypeName = useCallback(
		(apiConfigType: TranslationApiType) => {
			switch (apiConfigType) {
				case TranslationApiType.DeepL:
					return intl.formatMessage({ id: "tools.translation.type.deepl" });
				case TranslationApiType.Ollama:
					return intl.formatMessage({ id: "tools.translation.type.ollama" });
				case TranslationApiType.OpenAI:
					return intl.formatMessage({ id: "tools.translation.type.openai" });
				case TranslationApiType.TranslateGemma:
					return intl.formatMessage({ id: "tools.translation.type.translategemma" });
				case TranslationApiType.TencentHy:
					return intl.formatMessage({ id: "tools.translation.type.tencent_hy" });
				default:
					return apiConfigType;
			}
		},
		[intl],
	);

	const [
		supportedTranslationTypesLoading,
		setSupportedTranslationTypesLoading,
	] = useState(false);
	useEffect(() => {
		setSupportedTranslationTypesLoading(true);
		setSupportedTranslationTypes([
			...(translationApiConfigList?.map((item): TranslationServiceConfig => {
				return {
					type: item.api_type,
					name: getTranslationApiConfigTypeName(item.api_type),
					translationApiConfig: item,
					isOfficial: false,
				};
			}) ?? []),
		]);
		setSupportedTranslationTypesLoading(false);
	}, [
		setSupportedTranslationTypes,
		translationApiConfigList,
		getTranslationApiConfigTypeName,
	]);

	// 请求翻译的加载
	const [startTranslateLoading, setStartTranslateLoading] = useState(false);
	// 翻译内容的加载
	const [deltaTranslateLoading, setDeltaTranslateLoading] = useState(false);
	const [translatedContent, setTranslatedContent, translatedContentRef] =
		useStateRef<string>("");

	const customTranslation = useCallback(
		async (params: {
			sourceContent: string[];
			sourceLanguage: string;
			targetLanguage: string;
			translationType: string;
			translationDomain: TranslationDomain;
			requestId?: number;
		}): Promise<{
			success: boolean;
			result?: {
				content: string;
			}[];
		}> => {
		const config = supportedTranslationTypesRef.current.find(
			(item) => item.type === params.translationType,
		);

		if (!config || typeof config.type !== "string") {
			appError("[customTranslation] Config not found:", params.translationType);
			message.error(`找不到翻译配置：${params.translationType}`);
			return {
				success: false,
			};
		}

			if ("translationApiConfig" in config) {
				if (config.type === TranslationApiType.DeepL) {
					setStartTranslateLoading(true);

					let result: DeepLTranslateResult | undefined;
					try {
						result = await translateTextDeepL(
							config.translationApiConfig.api_uri,
							config.translationApiConfig.api_key,
							params.sourceContent,
							convertLanguageCodeToDeepLSourceLanguageCode(
								params.sourceLanguage,
							),
							convertLanguageCodeToDeepLTargetLanguageCode(
								params.targetLanguage,
							),
							config.translationApiConfig.deepl_prefer_quality_optimized ??
								false,
						);
					} catch (error) {
						appError("[customTranslation] translateTextDeepL error", error);
					}

					setStartTranslateLoading(false);

					if (!result) {
						return {
							success: false,
						};
					}

					options?.onComplete?.(
						result.translations.map((item) => ({
							content: item.text,
						})),
						params.requestId,
					);

					return {
						success: true,
						result: result.translations.map((item) => ({
							content: item.text,
						})),
					};
				}

				// 处理 Ollama 翻译 API
				if (config.type === TranslationApiType.Ollama) {
					const apiModel = config.translationApiConfig.api_model || "";
					if (!apiModel) {
						message.error("API 模型不能为空");
						return {
							success: false,
						};
					}

					// Ollama API 端点：/api/chat
					let apiUri = config.translationApiConfig.api_uri;
					// 如果用户输入的是基础 URI（没有/api/chat），自动添加
					if (!apiUri.endsWith("/api/chat")) {
						apiUri = `${apiUri.replace(/\/$/, "")}/api/chat`;
					}

					setStartTranslateLoading(true);

					let result: string | undefined;
					try {
						result = await translateTextOllama(
							apiUri,
							apiModel,
							params.sourceContent,
							params.sourceLanguage,
							params.targetLanguage,
							params.translationDomain,
							translationConfig?.translationSystemPrompt ??
								defaultTranslationPrompt,
						);
					} catch (error) {
						appError("[customTranslation] translateTextOllama error", error);
					}

					setStartTranslateLoading(false);

					if (!result) {
						return {
							success: false,
						};
					}

					// 按 %% 分割翻译结果，恢复为多个文本块
					const resultArray = result.split("%%").map((item) => ({
						content: item.trim().replace(/[\r\n]/g, " "),
					}));
					options?.onComplete?.(resultArray, params.requestId);
					setTranslatedContent(result);

					return {
						success: true,
						result: resultArray,
					};
				}

				// TranslateGemma 專用的翻譯 API（需特殊提示詞格式）
				if (config.type === TranslationApiType.TranslateGemma) {
					const apiModel = config.translationApiConfig.api_model || "";
					const apiKey = config.translationApiConfig.api_key || "";

					if (!apiModel) {
						message.error("API 模型不能为空");
						return {
							success: false,
						};
					}

					setStartTranslateLoading(true);

					let responseContent: string | undefined;
					try {
						responseContent = await translateTextTranslateGemma(
							config.translationApiConfig.api_uri,
							apiModel,
							apiKey,
							params.sourceContent,
							params.sourceLanguage,
							params.targetLanguage,
						);
					} catch (error) {
						appError("[customTranslation] translateTextTranslateGemma error", error);
					}

					setStartTranslateLoading(false);

					if (responseContent === undefined) {
						appError("[customTranslation] TranslateGemma request failed");
						return {
							success: false,
						};
					}

					// 按 %% 分割翻译结果，恢复为多个文本块
					const resultArray = responseContent.split("%%").map((item) => ({
						content: item.trim().replace(/[\r\n]/g, " "),
					}));
					options?.onComplete?.(resultArray, params.requestId);
					setTranslatedContent(responseContent);

					return {
						success: true,
						result: resultArray,
					};
				}

				// 处理腾讯 Hy-MT2 翻译 API（使用语言全称的 prompt 格式）
				if (config.type === TranslationApiType.TencentHy) {
					const apiModel = config.translationApiConfig.api_model || "";
					const apiKey = config.translationApiConfig.api_key || "";

					if (!apiModel) {
						message.error("API 模型不能为空");
						return {
							success: false,
						};
					}

					setStartTranslateLoading(true);

					let responseContent: string | undefined;
					try {
						responseContent = await translateTextTencentHy(
							config.translationApiConfig.api_uri,
							apiModel,
							apiKey,
							params.sourceContent,
							params.sourceLanguage,
							params.targetLanguage,
						);
					} catch (error) {
						appError("[customTranslation] translateTextTencentHy error", error);
					}

					setStartTranslateLoading(false);

					if (responseContent === undefined) {
						appError("[customTranslation] TencentHy request failed");
						return {
							success: false,
						};
					}

					// 按 %% 分割翻译结果，恢复为多个文本块
					const resultArray = responseContent.split("%%").map((item) => ({
						content: item.trim().replace(/[\r\n]/g, " "),
					}));
					options?.onComplete?.(resultArray, params.requestId);
					setTranslatedContent(responseContent);

					return {
						success: true,
						result: resultArray,
					};
				}

				// 处理 OpenAI 兼容格式的翻译 API
				if (config.type === TranslationApiType.OpenAI) {
					const apiModel = config.translationApiConfig.api_model || "";
					if (!apiModel) {
						message.error("API 模型不能为空");
						return {
							success: false,
						};
					}

					const client = new OpenAI({
						apiKey: config.translationApiConfig.api_key || "sk-no-key-required",
						baseURL: config.translationApiConfig.api_uri,
						dangerouslyAllowBrowser: true,
						fetch: appFetch,
					});

					setStartTranslateLoading(true);

					let responseContent: string = "";
					try {
						const streamResponse = await client.chat.completions.create({
							model: apiModel,
							messages: [
								{
									role: "system",
									content: getTranslationPrompt(
										translationConfig?.translationSystemPrompt ??
											defaultTranslationPrompt,
										sourceLanguage,
										targetLanguage,
										translationDomain,
									),
								},
								{
									role: "user",
									content: params.sourceContent.join("%%"),
								},
							],
							max_completion_tokens: chatConfig?.maxTokens ?? 4096,
							temperature: chatConfig?.temperature ?? 1,
							stream: true,
						});

						setDeltaTranslateLoading(true);
						try {
							setTranslatedContent("");
							for await (const event of streamResponse) {
								if (
									event.choices.length > 0 &&
									event.choices[0].delta.content
								) {
									setTranslatedContent(
										(prevContent) =>
											`${prevContent}${event.choices[0].delta.content}`,
									);
									responseContent += event.choices[0].delta.content;
									options?.onDeltaContent?.(event.choices[0].delta.content);
								}
							}
						} catch (error) {
							appError("[customTranslation] streamResponse error", error);
							throw error;
						}
						setDeltaTranslateLoading(false);
					} catch (error) {
						appError("[customTranslation] OpenAI translation error", error);
						message.error(`翻译失败：${(error as Error).message}`);
					} finally {
						setStartTranslateLoading(false);
					}

					const result =
						params.sourceContent.length > 1
							? responseContent
									.split("%%")
									.map((item) => ({ content: trim(item).replace(/[\r\n]/g, " ") }))
							: [{ content: responseContent.replace(/[\r\n]/g, " ") }];

					options?.onComplete?.(result, params.requestId);

					return {
						success: true,
						result: [{ content: responseContent }],
					};
				}
			}

			if (!("apiConfig" in config)) {
				return {
					success: false,
				};
			}

			const client = new OpenAI({
				apiKey: config.apiConfig.api_key,
				baseURL: config.apiConfig.api_uri,
				dangerouslyAllowBrowser: true,
				fetch: appFetch,
			});

			setStartTranslateLoading(true);

			let responseContent: string = "";
			try {
				const streamResponse = await client.chat.completions.create({
					model: config.apiConfig.api_model.replace(CUSTOM_MODEL_PREFIX, ""),
					messages: [
						{
							role: "system",
							content: getTranslationPrompt(
								translationConfig?.translationSystemPrompt ??
									defaultTranslationPrompt,
								params.sourceLanguage,
								params.targetLanguage,
								params.translationDomain,
							),
						},
						{
							role: "user",
							content: params.sourceContent.join("%%"),
						},
					],
					max_completion_tokens: chatConfig?.maxTokens ?? 4096,
					temperature: chatConfig?.temperature ?? 1,
					stream: true,
				});

				setDeltaTranslateLoading(true);
				try {
					setTranslatedContent("");
					for await (const event of streamResponse) {
						if (event.choices.length > 0 && event.choices[0].delta.content) {
							setTranslatedContent(
								(prevContent) =>
									`${prevContent}${event.choices[0].delta.content}`,
							);
							responseContent += event.choices[0].delta.content;
							options?.onDeltaContent?.(event.choices[0].delta.content);
						}
					}
				} catch (error) {
					appError("[customTranslation] streamResponse error", error);
					throw error;
				}
				setDeltaTranslateLoading(false);
			} catch (error) {
				appError("[customTranslation] OpenAI translation error", error);
				message.error(`翻译失败：${(error as Error).message}`);
			} finally {
				setStartTranslateLoading(false);
			}

			const result =
				params.sourceContent.length > 1
					? responseContent.split("%%").map((item) => ({ content: trim(item).replace(/[\r\n]/g, " ") }))
					: [{ content: responseContent.replace(/[\r\n]/g, " ") }];

			options?.onComplete?.(result, params.requestId);

			return {
				success: true,
				result: [{ content: responseContent }],
			};
		},
		[
			sourceLanguage,
			targetLanguage,
			translationDomain,
			supportedTranslationTypesRef,
			chatConfig?.maxTokens,
			chatConfig?.temperature,
			options,
			translationConfig?.translationSystemPrompt,
			setTranslatedContent,
			message,
		],
	);

	const requestTranslate = useCallback(
		async (sourceContent: string[], requestId?: number) => {
			const translationType = translationTypeRef.current;
			const translationDomain = translationDomainRef.current;
			const sourceLanguage = sourceLanguageRef.current;
			const targetLanguage = targetLanguageRef.current;

			if (typeof translationType === "string") {
				const result = await customTranslation({
					sourceContent: sourceContent,
					sourceLanguage: sourceLanguage,
					targetLanguage: targetLanguage,
					translationType: translationType,
					translationDomain: translationDomain,
					requestId: requestId,
				});
				if (result.success) {
					return;
				}
			}

			appError("[requestTranslate] No valid translation type found");
			message.error("翻译失败：未找到有效的翻译配置");
		},
		[
			customTranslation,
			sourceLanguageRef,
			message,
			targetLanguageRef,
			translationDomainRef,
			translationTypeRef,
		],
	);

	const updateTranslationDomain = useCallback(
		(translationDomain: TranslationDomain) => {
			if (options?.enableCacheConfig) {
				updateAppSettings(
					AppSettingsGroup.FunctionTranslationCache,
					{ cacheTranslationDomain: translationDomain },
					true,
					true,
					false,
					true,
					false,
				);
			} else {
				updateAppSettings(
					AppSettingsGroup.FunctionTranslation,
					{ translationDomain },
					true,
					true,
					true,
					true,
					false,
				);
			}
		},
		[updateAppSettings, options?.enableCacheConfig],
	);

	const updateTranslationType = useCallback(
		(translationType: TranslationType | string) => {
			if (options?.enableCacheConfig) {
				updateAppSettings(
					AppSettingsGroup.FunctionTranslationCache,
					{ cacheTranslationType: translationType },
					true,
					true,
					false,
					true,
					false,
				);
			} else {
				updateAppSettings(
					AppSettingsGroup.FunctionTranslation,
					{ translationType },
					true,
					true,
					true,
					true,
					false,
				);
			}
		},
		[updateAppSettings, options?.enableCacheConfig],
	);

	const updateSourceLanguage = useCallback(
		(sourceLanguage: string) => {
			if (options?.enableCacheConfig) {
				updateAppSettings(
					AppSettingsGroup.FunctionTranslationCache,
					{ cacheSourceLanguage: sourceLanguage },
					true,
					true,
					false,
					true,
					false,
				);
			} else {
				updateAppSettings(
					AppSettingsGroup.FunctionTranslation,
					{ sourceLanguage },
					true,
					true,
					true,
					true,
					false,
				);
			}
		},
		[updateAppSettings, options?.enableCacheConfig],
	);

	const updateTargetLanguage = useCallback(
		(targetLanguage: string) => {
			if (options?.enableCacheConfig) {
				updateAppSettings(
					AppSettingsGroup.FunctionTranslationCache,
					{ cacheTargetLanguage: targetLanguage },
					true,
					true,
					false,
					true,
					false,
				);
			} else {
				updateAppSettings(
					AppSettingsGroup.FunctionTranslation,
					{ targetLanguage },
					true,
					true,
					true,
					true,
					false,
				);
			}
		},
		[updateAppSettings, options?.enableCacheConfig],
	);

	const getTranslatedContent = useCallback(() => {
		return translatedContentRef.current;
	}, [translatedContentRef]);

	return {
		updateTranslationDomain,
		updateTranslationType,
		updateSourceLanguage,
		updateTargetLanguage,
		requestTranslate,
		startTranslateLoading,
		deltaTranslateLoading,
		translatedContent,
		translationType,
		translationDomain,
		sourceLanguage,
		targetLanguage,
		supportedTranslationTypes,
		supportedTranslationTypesLoading,
		getTranslatedContent,
	};
};
