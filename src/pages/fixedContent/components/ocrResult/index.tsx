import { Menu } from "@tauri-apps/api/menu";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { theme } from "antd";
import Color from "color";
import OpenAI from "openai";
import {
	useCallback,
	useContext,
	useEffect,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
} from "react";
import { FormattedMessage, useIntl } from "react-intl";
import { ocrDetect, ocrDetectWithSharedBuffer } from "@/commands/ocr";
import { createWebViewSharedBufferChannel } from "@/commands/webview";
import { PLUGIN_ID_RAPID_OCR } from "@/constants/pluginService";
import { AntdContext } from "@/contexts/antdContext";
import { AppContext } from "@/contexts/appContext";
import { AppSettingsPublisher } from "@/contexts/appSettingsActionContext";
import { usePluginServiceContext } from "@/contexts/pluginServiceContext";
import { useTranslationRequest } from "@/core/translations";
import { releaseOcrSession } from "@/functions/ocr";
import { useHotkeysApp } from "@/hooks/useHotkeysApp";
import { useStateRef } from "@/hooks/useStateRef";
import { useStateSubscriber } from "@/hooks/useStateSubscriber";
import type { OcrBlocksSelectedText } from "@/pages/draw/components/ocrBlocks";
import {
	type CaptureBoundingBoxInfo,
	ElementDraggingPublisher,
} from "@/pages/draw/extra";
import { CUSTOM_MODEL_PREFIX, MarkdownContent } from "@/pages/tools/chat/page";
import { appFetch, getUrl } from "@/services/tools";
import { getChatModelsWithCache } from "@/services/tools/chat";
import { AppSettingsGroup, type ChatApiConfig } from "@/types/appSettings";
import type { OcrDetectResult } from "@/types/commands/ocr";
import type { ElementRect } from "@/types/commands/screenshot";
import { writeHtmlToClipboard, writeTextToClipboard } from "@/utils/clipboard";
import { appError } from "@/utils/log";
import { getPlatformValue } from "@/utils/platform";
import { randomString } from "@/utils/random";
import { getWebViewSharedBuffer } from "@/utils/webview";
import {
	alignTranslatedBySourceProportion,
	getOcrResultIframeSrcDoc,
} from "./extra";

// 定义角度阈值常量（以度为单位）
const ROTATION_THRESHOLD = 3; // 小于3度的旋转被视为误差，不进行旋转

export type AppOcrResult = {
	result: OcrDetectResult;
	ignoreScale: boolean;
};

export type AllOcrResult = {
	ocrResult: AppOcrResult | undefined;
	translatedResult: AppOcrResult | undefined;
	visionModelHtmlResult: AppOcrResult | undefined;
	visionModelMarkdownResult: AppOcrResult | undefined;
	currentOcrResultType: OcrResultType | undefined;
};

export type OcrResultInitDrawCanvasParams = {
	selectRect: ElementRect;
	canvas: HTMLCanvasElement;
	captureBoundingBoxInfo: CaptureBoundingBoxInfo;
	/** 已有的 OCR 结果 */
	allOcrResult: AllOcrResult | undefined;
};

export type OcrResultInitImageParams = {
	canvas: HTMLCanvasElement;
	monitorScaleFactor: number;
};

export type OcrResultActionType = {
	init: (
		params: OcrResultInitDrawCanvasParams | OcrResultInitImageParams,
	) => Promise<void>;
	setEnable: (enable: boolean | ((enable: boolean) => boolean)) => void;
	setScale: (scale: number) => void;
	clear: () => void;
	getOcrResult: () =>
		| (AppOcrResult & { ocrResultType: OcrResultType })
		| undefined;
	getAllOcrResult: () => AllOcrResult | undefined;
	getSelectedText: () => OcrBlocksSelectedText | undefined;
	startTranslate: () => void;
	switchOcrResult: (ocrResultType: OcrResultType) => void;
	convertImageToHtml: (canvas: HTMLCanvasElement) => Promise<void>;
	convertImageToMarkdown: (canvas: HTMLCanvasElement) => Promise<void>;
};

export const covertOcrResultToText = (ocrResult: OcrDetectResult) => {
	return ocrResult.text_blocks.map((block) => block.text).join("\n");
};

/**
 * 對文本塊按閱讀順序進行排序（從上到下，從左到右）
 */
export const sortTextBlocks = (blocks: OcrDetectResult["text_blocks"]) => {
	return [...blocks].sort((a, b) => {
		const ay =
			(a.box_points[0].y +
				a.box_points[1].y +
				a.box_points[2].y +
				a.box_points[3].y) /
			4;
		const by =
			(b.box_points[0].y +
				b.box_points[1].y +
				b.box_points[2].y +
				b.box_points[3].y) /
			4;

		// 判斷是否在同一行（容差為平均高度的一半）
		const aHeight = Math.sqrt(
			(a.box_points[3].x - a.box_points[0].x) ** 2 +
				(a.box_points[3].y - a.box_points[0].y) ** 2,
		);
		const bHeight = Math.sqrt(
			(b.box_points[3].x - b.box_points[0].x) ** 2 +
				(b.box_points[3].y - b.box_points[0].y) ** 2,
		);
		const rowThreshold = Math.min(aHeight, bHeight) / 2;

		if (Math.abs(ay - by) > rowThreshold) {
			return ay - by;
		}

		const ax =
			(a.box_points[0].x +
				a.box_points[1].x +
				a.box_points[2].x +
				a.box_points[3].x) /
			4;
		const bx =
			(b.box_points[0].x +
				b.box_points[1].x +
				b.box_points[2].x +
				b.box_points[3].x) /
			4;
		return ax - bx;
	});
};

export type ReadingModeParagraph = {
	text: string;
	points: { x: number; y: number }[]; // 4 points: tl, tr, br, bl
};

/**
 * 將相鄰的文本塊合併為段落（閱讀模式）
 */
export const mergeBlocksIntoParagraphs = (
	blocks: OcrDetectResult["text_blocks"],
): ReadingModeParagraph[] => {
	if (blocks.length === 0) return [];
	const sorted = sortTextBlocks(blocks);
	const paragraphs: ReadingModeParagraph[] = [];

	let currentGroup: OcrDetectResult["text_blocks"] = [];

	sorted.forEach((block) => {
		if (currentGroup.length === 0) {
			currentGroup.push(block);
		} else {
			const last = currentGroup[currentGroup.length - 1];
			// 垂直距離檢測
			const ay = (block.box_points[0].y + block.box_points[3].y) / 2;
			const py = (last.box_points[0].y + last.box_points[3].y) / 2;
			const ph = last.box_points[3].y - last.box_points[0].y;

			// 如果在同一行或垂直距離在一個行高以內，則視為同一段
			if (Math.abs(ay - py) < ph * 1.6) {
				currentGroup.push(block);
			} else {
				paragraphs.push(createParagraphFromBlocks(currentGroup));
				currentGroup = [block];
			}
		}
	});
	if (currentGroup.length > 0)
		paragraphs.push(createParagraphFromBlocks(currentGroup));
	return paragraphs;
};

const createParagraphFromBlocks = (
	group: OcrDetectResult["text_blocks"],
): ReadingModeParagraph => {
	const text = group.map((b) => b.text).join(" ");
	const allX = group.flatMap((b) => b.box_points.map((p) => p.x));
	const allY = group.flatMap((b) => b.box_points.map((p) => p.y));

	const minX = Math.min(...allX);
	const maxX = Math.max(...allX);
	const minY = Math.min(...allY);
	const maxY = Math.max(...allY);

	return {
		text,
		points: [
			{ x: minX, y: minY },
			{ x: maxX, y: minY },
			{ x: maxX, y: maxY },
			{ x: minX, y: maxY },
		],
	};
};

export enum OcrResultType {
	Ocr = "ocr",
	Translated = "translated",
	VisionModelHtml = "visionModelHtml",
	VisionModelMarkdown = "visionModelMarkdown",
}

export type VisionModel = {
	config: ChatApiConfig;
	isOfficial: boolean;
};

export const useVisionModelList = () => {
	const [getAppSettings] = useStateSubscriber(AppSettingsPublisher, undefined);

	const customVisionModelListRef = useRef<VisionModel[]>(undefined);
	const getVisionModelList = useCallback(async () => {
		const settings = getAppSettings();
		const visionModelList = settings[
			AppSettingsGroup.FunctionChat
		].chatApiConfigList
			.filter((config) => config.support_vision)
			.map((config) => {
				return {
					config: {
						...config,
						api_model: `${CUSTOM_MODEL_PREFIX}${config.api_model}`,
					},
					isOfficial: false,
				};
			});

		if (!customVisionModelListRef.current) {
			const res = await getChatModelsWithCache();
			customVisionModelListRef.current = (res ?? [])
				.filter((item) => item.support_vision)
				.map((item) => {
					return {
						config: {
							api_uri: getUrl("api/v1/"),
							api_key: "",
							api_model: item.model,
							model_name: item.name,
							support_thinking: item.thinking,
							support_vision: item.support_vision,
						},
						isOfficial: true,
					};
				});
		}

		return [...visionModelList, ...customVisionModelListRef.current];
	}, [getAppSettings]);

	return useMemo(() => {
		return {
			getVisionModelList,
		};
	}, [getVisionModelList]);
};

export const OcrResult: React.FC<{
	zIndex: number;
	actionRef: React.RefObject<OcrResultActionType | undefined>;
	onOcrDetect?: (ocrResult: OcrDetectResult) => void;
	onContextMenu?: (event: React.MouseEvent<HTMLDivElement>) => void;
	onWheel?: (event: React.WheelEvent<HTMLDivElement>) => void;
	enableCopy?: boolean;
	disabled?: boolean;
	onMouseDown?: (event: React.MouseEvent<HTMLDivElement>) => void;
	onMouseMove?: (event: React.MouseEvent<HTMLDivElement>) => void;
	onMouseUp?: (event: React.MouseEvent<HTMLDivElement>) => void;
	onCurrentOcrResultChange?: (
		ocrResult: (AppOcrResult & { ocrResultType: OcrResultType }) | undefined,
	) => void;
	onTranslatedResultChange?: (ocrResult: AppOcrResult | undefined) => void;
	onOcrResultChange?: (ocrResult: AppOcrResult | undefined) => void;
	style?: React.CSSProperties;
	onTranslateLoading?: (loading: boolean) => void;
	onVisionModelHtmlLoading?: (loading: boolean) => void;
	onVisionModelHtmlResultChange?: (ocrResult: AppOcrResult | undefined) => void;
	onVisionModelMarkdownLoading?: (loading: boolean) => void;
	onVisionModelMarkdownResultChange?: (
		ocrResult: AppOcrResult | undefined,
	) => void;
}> = ({
	zIndex,
	actionRef,
	onOcrDetect,
	onContextMenu: onContextMenuProp,
	onWheel,
	enableCopy,
	disabled,
	onMouseDown,
	onMouseMove,
	onMouseUp,
	style,
	onTranslatedResultChange,
	onOcrResultChange,
	onCurrentOcrResultChange,
	onTranslateLoading,
	onVisionModelHtmlLoading,
	onVisionModelHtmlResultChange,
	onVisionModelMarkdownLoading,
	onVisionModelMarkdownResultChange,
}) => {
	const intl = useIntl();
	const { token } = theme.useToken();
	const { message } = useContext(AntdContext);
	const { currentTheme } = useContext(AppContext);

	const containerElementRef = useRef<HTMLDivElement>(null);
	const textContainerElementRef = useRef<HTMLDivElement>(null);
	const textIframeContainerElementWrapRef = useRef<HTMLDivElement>(null);
	const textIframeContainerElementRef = useRef<HTMLIFrameElement>(null);
	const [textContainerContent, setTextContainerContent] = useState("");

	const [getAppSettings] = useStateSubscriber(AppSettingsPublisher, undefined);

	// 视觉理解模型
	const { getVisionModelList } = useVisionModelList();

	const [currentOcrResult, setCurrentOcrResult, currentOcrResultRef] =
		useStateRef<(AppOcrResult & { ocrResultType: OcrResultType }) | undefined>(
			undefined,
		);

	const enableRef = useRef<boolean>(false);
	const captureBoundingBoxInfoRef = useRef<CaptureBoundingBoxInfo | undefined>(
		undefined,
	);
	const canvasRef = useRef<HTMLCanvasElement | undefined>(undefined);
	const setEnable = useCallback(
		(enable: boolean | ((enable: boolean) => boolean)) => {
			if (!containerElementRef.current) {
				return;
			}

			if (typeof enable === "function") {
				enableRef.current = enable(enableRef.current);
			} else {
				enableRef.current = enable;
			}

			if (enableRef.current) {
				containerElementRef.current.style.opacity = "1";
				containerElementRef.current.style.pointerEvents = "auto";
			} else {
				containerElementRef.current.style.opacity = "0";
				containerElementRef.current.style.pointerEvents = "none";
			}
		},
		[],
	);

	const selectRectRef = useRef<ElementRect | undefined>(undefined);
	const monitorScaleFactorRef = useRef<number | undefined>(undefined);

	const sampleCanvasBackgroundColor = useCallback(
		(block: OcrDetectResult["text_blocks"][0]): { bg: string; fg: string } => {
			const canvas = canvasRef.current;
			if (!canvas) {
				return { bg: "#ffffff", fg: "#000000" };
			}
			const ctx = canvas.getContext("2d");
			if (!ctx) {
				return { bg: "#ffffff", fg: "#000000" };
			}

			const points = block.box_points;
			const padding = 4;
			const regionX = Math.max(
				0,
				Math.floor(Math.min(points[0].x, points[3].x)) - padding,
			);
			const regionY = Math.max(
				0,
				Math.floor(Math.min(points[0].y, points[1].y)) - padding,
			);
			const regionMaxX = Math.min(
				canvas.width,
				Math.ceil(Math.max(points[1].x, points[2].x)) + padding,
			);
			const regionMaxY = Math.min(
				canvas.height,
				Math.ceil(Math.max(points[2].y, points[3].y)) + padding,
			);
			const regionW = regionMaxX - regionX;
			const regionH = regionMaxY - regionY;

			if (regionW <= 0 || regionH <= 0) {
				return { bg: "#ffffff", fg: "#000000" };
			}

			const imageData = ctx.getImageData(regionX, regionY, regionW, regionH);
			const data = imageData.data;

			let totalR = 0;
			let totalG = 0;
			let totalB = 0;
			let count = 0;

			const sampleEdge = (lx: number, ly: number) => {
				const px = Math.round(lx) - regionX;
				const py = Math.round(ly) - regionY;
				if (px < 0 || px >= regionW || py < 0 || py >= regionH) return;
				const idx = (py * regionW + px) * 4;
				totalR += data[idx];
				totalG += data[idx + 1];
				totalB += data[idx + 2];
				count++;
			};

			const minX = Math.floor(Math.min(points[0].x, points[3].x));
			const maxX = Math.ceil(Math.max(points[1].x, points[2].x));
			const minY = Math.floor(Math.min(points[0].y, points[1].y));
			const maxY = Math.ceil(Math.max(points[2].y, points[3].y));
			const stepX = Math.max(1, Math.floor((maxX - minX) / 5));
			const stepY = Math.max(1, Math.floor((maxY - minY) / 5));

			for (let x = minX; x <= maxX; x += stepX) {
				sampleEdge(x, minY - padding);
				sampleEdge(x, maxY + padding);
			}
			for (let y = minY; y <= maxY; y += stepY) {
				sampleEdge(minX - padding, y);
				sampleEdge(maxX + padding, y);
			}

			if (count === 0) {
				return { bg: "#ffffff", fg: "#000000" };
			}

			const avgR = Math.round(totalR / count);
			const avgG = Math.round(totalG / count);
			const avgB = Math.round(totalB / count);
			const luminance = (0.299 * avgR + 0.587 * avgG + 0.114 * avgB) / 255;

			return {
				bg: `rgb(${avgR}, ${avgG}, ${avgB})`,
				fg: luminance > 0.5 ? "#000000" : "#ffffff",
			};
		},
		[],
	);

	const updateOcrTextElements = useCallback(
		async (
			ocrResult: OcrDetectResult,
			ignoreScale: boolean,
			ocrResultType: OcrResultType,
			options?: {
				ignoreResetValue?: boolean;
			},
		) => {
			const monitorScaleFactor = monitorScaleFactorRef.current;
			const selectRect = selectRectRef.current;

			if (!selectRect || !monitorScaleFactor) {
				return;
			}

			setCurrentOcrResult({
				result: ocrResult,
				ignoreScale: ignoreScale,
				ocrResultType: ocrResultType,
			});

			const transformScale = 1 / monitorScaleFactor;

			const textContainerElement = textContainerElementRef.current;
			const textIframeContainerWrapElement =
				textIframeContainerElementWrapRef.current;
			if (!textContainerElement || !textIframeContainerWrapElement) {
				return;
			}

			// 檢測是否為固定窗口模式（當窗口尺寸與選區縮放後的尺寸一致時）
			const isFixedWindow =
				Math.abs(
					window.innerWidth -
						(selectRect.max_x - selectRect.min_x) * transformScale,
				) < 10;

			const baseX = isFixedWindow ? 0 : selectRect.min_x * transformScale;
			const baseY = isFixedWindow ? 0 : selectRect.min_y * transformScale;

			if (containerElementRef.current && !options?.ignoreResetValue) {
				containerElementRef.current.style.opacity = "0";
			}

			textContainerElement.innerHTML = "";

			textContainerElement.style.left =
				textIframeContainerWrapElement.style.left = `${baseX}px`;
			textContainerElement.style.top =
				textIframeContainerWrapElement.style.top = `${baseY}px`;
			textContainerElement.style.width =
				textIframeContainerWrapElement.style.width = `${(selectRect.max_x - selectRect.min_x) * transformScale}px`;
			textContainerElement.style.height =
				textIframeContainerWrapElement.style.height = `${(selectRect.max_y - selectRect.min_y) * transformScale}px`;

			if (
				ocrResultType === OcrResultType.VisionModelHtml ||
				ocrResultType === OcrResultType.VisionModelMarkdown
			) {
				setTextContainerContent(ocrResult.text_blocks[0].text);
				if (containerElementRef.current && enableRef.current) {
					containerElementRef.current.style.opacity = "1";
				}
				return;
			}

			const isTranslated = ocrResultType === OcrResultType.Translated;

			const validBlocks = ocrResult.text_blocks.filter(
				(block) => !Number.isNaN(block.text_score) && block.text_score >= 0.3,
			);

			if (isTranslated && !ignoreScale) {
				// --- 翻譯模式：全區域背景覆蓋 + 逐行 Flow 排列 ---
				const containerWidth =
					(selectRect.max_x - selectRect.min_x) * transformScale;
				const containerHeight =
					(selectRect.max_y - selectRect.min_y) * transformScale;

				// 按 Y 座標排序再按 X 排序，模擬閱讀順序
				const sorted = [...validBlocks].sort((a, b) => {
					const aY = Math.min(a.box_points[0].y, a.box_points[1].y);
					const bY = Math.min(b.box_points[0].y, b.box_points[1].y);
					if (
						Math.abs(aY - bY) <
						Math.min(
							Math.abs(a.box_points[3].y - a.box_points[0].y),
							Math.abs(b.box_points[3].y - b.box_points[0].y),
						) *
							0.5
					) {
						return (
							Math.min(a.box_points[0].x, a.box_points[3].x) -
							Math.min(b.box_points[0].x, b.box_points[3].x)
						);
					}
					return aY - bY;
				});

				// 按行分組
				type LineGroup = typeof sorted;
				const lines: LineGroup[] = [];
				for (const block of sorted) {
					const blockTopY = Math.min(
						block.box_points[0].y,
						block.box_points[1].y,
					);
					const blockBottomY = Math.max(
						block.box_points[2].y,
						block.box_points[3].y,
					);
					const blockMidY = (blockTopY + blockBottomY) / 2;
					let placed = false;
					for (const line of lines) {
						const lineTop = Math.min(
							...line.map((b) =>
								Math.min(b.box_points[0].y, b.box_points[1].y),
							),
						);
						const lineBottom = Math.max(
							...line.map((b) =>
								Math.max(b.box_points[2].y, b.box_points[3].y),
							),
						);
						if (blockMidY >= lineTop && blockMidY <= lineBottom) {
							line.push(block);
							placed = true;
							break;
						}
					}
					if (!placed) {
						lines.push([block]);
					}
				}

				const lineTexts = lines.map((line) => {
					line.sort(
						(a, b) =>
							Math.min(a.box_points[0].x, a.box_points[3].x) -
							Math.min(b.box_points[0].x, b.box_points[3].x),
					);
					return line.map((b) => b.text).join("");
				});

				// 取整體背景色
				const wholeBlock = {
					box_points: [
						{ x: 0, y: 0 },
						{ x: selectRect.max_x - selectRect.min_x, y: 0 },
						{
							x: selectRect.max_x - selectRect.min_x,
							y: selectRect.max_y - selectRect.min_y,
						},
						{ x: 0, y: selectRect.max_y - selectRect.min_y },
					],
					text: "",
					text_score: 1,
				};
				const { bg, fg } = sampleCanvasBackgroundColor(
					wholeBlock as OcrDetectResult["text_blocks"][0],
				);

				const lineHeightRatio = 1.3;

				// 背景遮罩
				const bgElement = document.createElement("div");
				bgElement.className = "ocr-result-text-background-element";
				bgElement.style.position = "absolute";
				bgElement.style.left = "0";
				bgElement.style.top = "0";
				bgElement.style.width = `${containerWidth}px`;
				bgElement.style.height = `${containerHeight}px`;
				bgElement.style.backgroundColor = bg;

				// 文字容器
				const textWrapElement = document.createElement("div");
				textWrapElement.style.position = "absolute";
				textWrapElement.style.left = "0";
				textWrapElement.style.top = "0";
				textWrapElement.style.width = `${containerWidth}px`;
				textWrapElement.style.height = `${containerHeight}px`;
				textWrapElement.style.display = "flex";
				textWrapElement.style.flexDirection = "column";
				textWrapElement.style.justifyContent = "center";
				textWrapElement.style.boxSizing = "border-box";
				textWrapElement.style.overflow = "hidden";
				textWrapElement.style.zIndex = "1";

				const lineElements: HTMLDivElement[] = [];
				for (const lineText of lineTexts) {
					const lineElement = document.createElement("div");
					lineElement.innerText = lineText;
					lineElement.className = "ocr-result-text-element";
					lineElement.style.lineHeight = `${lineHeightRatio}`;
					lineElement.style.color = fg;
					lineElement.style.whiteSpace = "normal";
					lineElement.style.wordBreak = "break-all";
					lineElement.style.cursor = "text";
					lineElement.setAttribute("onmousedown", "event.stopPropagation();");
					textWrapElement.appendChild(lineElement);
					lineElements.push(lineElement);
				}

				textContainerElement.appendChild(bgElement);
				textContainerElement.appendChild(textWrapElement);

				// 二分法找到能完整顯示所有內容的最大字號
				await new Promise<void>((resolve) => {
					setTimeout(() => {
						let lo = 8;
						let hi = 40;
						let bestSize = lo;

						while (lo <= hi) {
							const mid = Math.floor((lo + hi) / 2);
							for (const el of lineElements) {
								el.style.fontSize = `${mid}px`;
							}
							const totalHeight = textWrapElement.scrollHeight;
							if (totalHeight <= containerHeight) {
								bestSize = mid;
								lo = mid + 1;
							} else {
								hi = mid - 1;
							}
						}

						for (const el of lineElements) {
							el.style.fontSize = `${bestSize}px`;
						}
						resolve();
					}, 17);
				});
			} else {
				// --- OCR 原文模式 / ignoreScale 模式：逐塊渲染 ---
				await Promise.all(
					validBlocks.map(async (block) => {
						const rectLeftTopX = block.box_points[0].x * transformScale;
						const rectLeftTopY = block.box_points[0].y * transformScale;
						const rectRightTopX = block.box_points[1].x * transformScale;
						const rectRightTopY = block.box_points[1].y * transformScale;
						const rectRightBottomX = block.box_points[2].x * transformScale;
						const rectRightBottomY = block.box_points[2].y * transformScale;
						const rectLeftBottomX = block.box_points[3].x * transformScale;
						const rectLeftBottomY = block.box_points[3].y * transformScale;

						const centerX =
							(rectLeftTopX +
								rectRightTopX +
								rectRightBottomX +
								rectLeftBottomX) /
							4;
						const centerY =
							(rectLeftTopY +
								rectRightTopY +
								rectRightBottomY +
								rectLeftBottomY) /
							4;

						const rotationRad = Math.atan2(
							rectRightTopY - rectLeftTopY,
							rectRightTopX - rectLeftTopX,
						);
						let rotationDeg = rotationRad * (180 / Math.PI);

						if (Math.abs(rotationDeg) < ROTATION_THRESHOLD) {
							rotationDeg = 0;
						}

						const width = Math.sqrt(
							(rectRightTopX - rectLeftTopX) ** 2 +
								(rectRightTopY - rectLeftTopY) ** 2,
						);
						const height = Math.sqrt(
							(rectLeftBottomX - rectLeftTopX) ** 2 +
								(rectLeftBottomY - rectLeftTopY) ** 2,
						);

						const textElement = document.createElement("div");
						textElement.innerText = block.text;
						textElement.style.display = "inline-block";
						textElement.className = "ocr-result-text-element";

						const textWrapElement = document.createElement("div");
						const textBackgroundElement = document.createElement("div");
						textBackgroundElement.className =
							"ocr-result-text-background-element";
						textBackgroundElement.style.position =
							textWrapElement.style.position = "absolute";
						textBackgroundElement.style.width =
							textWrapElement.style.width = `${width}px`;
						textBackgroundElement.style.height =
							textWrapElement.style.height = `${height}px`;
						textBackgroundElement.style.transformOrigin =
							textWrapElement.style.transformOrigin = "center";

						textWrapElement.style.display = "flex";
						textWrapElement.style.alignItems = "center";
						textWrapElement.style.justifyContent = "center";
						textWrapElement.style.backgroundColor = "transparent";
						textWrapElement.style.zIndex = "1";

						if (isTranslated) {
							const { bg, fg } = sampleCanvasBackgroundColor(block);
							textBackgroundElement.style.backgroundColor = bg;
							textElement.style.color = fg;
						} else {
							textBackgroundElement.style.backgroundColor = Color(
								token.colorBgContainer,
							)
								.alpha(0.42)
								.toString();
							textElement.style.color = token.colorText;
						}

						const isVertical = !ignoreScale && height > width * 1.5;
						if (isVertical) {
							textWrapElement.style.writingMode = "vertical-rl";
						}

						if (ignoreScale) {
							textElement.style.whiteSpace = "normal";
							textElement.style.fontSize = "16px";
							textElement.style.wordBreak = "break-all";
						} else {
							textElement.style.fontSize = "12px";
							textElement.style.whiteSpace = "nowrap";
							textWrapElement.style.textAlign = "center";
						}

						textElement.setAttribute("onmousedown", "event.stopPropagation();");
						textElement.style.cursor = "text";

						textWrapElement.appendChild(textElement);
						textContainerElement.appendChild(textBackgroundElement);
						textContainerElement.appendChild(textWrapElement);

						await new Promise((resolve) => {
							setTimeout(() => {
								let textWidth = textElement.clientWidth;
								let textHeight = textElement.clientHeight;
								if (isVertical) {
									textWidth -= 1;
								} else {
									textHeight -= 1;
								}

								const scale = Math.min(height / textHeight, width / textWidth);
								textElement.style.transform = `scale(${scale})`;
								const leftWidth = Math.max(0, width - textWidth * scale);
								let letterSpaceWidth = 0;
								if (textElement.innerText.length > 1) {
									const letterSpaceCount = textElement.innerText.length + 1;
									letterSpaceWidth = leftWidth / letterSpaceCount / scale;
								}
								textElement.style.letterSpacing = `${letterSpaceWidth}px`;
								textElement.style.textIndent = `${letterSpaceWidth}px`;
								textBackgroundElement.style.transform =
									textWrapElement.style.transform = `translate(${centerX - width * 0.5}px, ${centerY - height * 0.5}px) rotate(${rotationDeg}deg)`;

								resolve(undefined);
							}, 17);
						});
					}),
				);
			}
			setTextContainerContent(
				textContainerElement.innerHTML ? textContainerElement.innerHTML : " ",
			);
			if (containerElementRef.current && enableRef.current) {
				containerElementRef.current.style.opacity = "1";
			}
		},
		[
			token.colorBgContainer,
			token.colorText,
			setCurrentOcrResult,
			sampleCanvasBackgroundColor,
		],
	);
	const setScale = useCallback((scale: number) => {
		if (
			!textContainerElementRef.current ||
			!textIframeContainerElementWrapRef.current
		) {
			return;
		}

		textContainerElementRef.current.style.transform = `scale(${scale / 100})`;
		textIframeContainerElementWrapRef.current.style.transform = `scale(${scale / 100})`;
	}, []);

	const ocrDetectWithSharedBufferAction = useCallback(
		async (
			canvas: HTMLCanvasElement,
			scaleFactor: number,
			detectAngle: boolean,
		): Promise<OcrDetectResult | undefined> => {
			const sharedBufferChannelId = `ocrDetectByCanvas:${Date.now()}:${randomString(8)}`;
			const getWebViewSharedBufferPromise = getWebViewSharedBuffer(
				sharedBufferChannelId,
			);

			const createResult = await createWebViewSharedBufferChannel(
				sharedBufferChannelId,
				canvas.width * canvas.height * 4 + 8, // 后 8 个字节写入宽高
			);
			if (!createResult) {
				return undefined;
			}

			const imageDataArray = canvas
				.getContext("2d")
				?.getImageData(0, 0, canvas.width, canvas.height);
			if (!imageDataArray) {
				appError("[ocrDetectByCanvas] imageDataArray is undefined");
				return undefined;
			}

			const reciveData = (await getWebViewSharedBufferPromise) as unknown as
				| SharedArrayBuffer
				| undefined;
			if (!reciveData) {
				appError("[ocrDetectByCanvas] reciveData is undefined");
				return undefined;
			}

			// 将 ImageData 写入 SharedArrayBuffer
			const sharedArray = new Uint8ClampedArray(reciveData);
			sharedArray.set(imageDataArray.data);

			// 将宽高以 u32 字节形式写入最后 8 个字节（使用 Uint32Array 更高效）
			const u32Array = new Uint32Array(
				reciveData,
				imageDataArray.data.length,
				2,
			);
			u32Array[0] = canvas.width;
			u32Array[1] = canvas.height;

			return ocrDetectWithSharedBuffer(
				sharedBufferChannelId,
				scaleFactor,
				detectAngle,
			);
		},
		[],
	);

	const ocrDetectByCanvas = useCallback(
		async (
			canvas: HTMLCanvasElement,
			scaleFactor: number,
			detectAngle: boolean,
		): Promise<OcrDetectResult | undefined> => {
			const ocrResultWithSharedBuffer = await ocrDetectWithSharedBufferAction(
				canvas,
				scaleFactor,
				detectAngle,
			);

			if (ocrResultWithSharedBuffer) {
				return ocrResultWithSharedBuffer;
			}

			const imageBlob = await new Promise<Blob | null>((resolve) => {
				canvas.toBlob(resolve, "image/png", 1);
			});

			if (!imageBlob) {
				return undefined;
			}

			const ocrResult = await ocrDetect(
				await imageBlob.arrayBuffer(),
				scaleFactor,
				detectAngle,
			);
			return ocrResult;
		},
		[ocrDetectWithSharedBufferAction],
	);

	/** 请求 ID，避免 OCR 检测中切换工具后仍然触发 OCR 结果 */
	const requestIdRef = useRef<number>(0);
	const { isReady } = usePluginServiceContext();

	const [ocrResult, setOcrResult, ocrResultRef] = useStateRef<
		AppOcrResult | undefined
	>(undefined);
	const [translatorOcrResult, setTranslatorOcrResult, translatorOcrResultRef] =
		useStateRef<AppOcrResult | undefined>(undefined);
	const [
		visionModelHtmlResult,
		setVisionModelHtmlResult,
		visionModelHtmlResultRef,
	] = useStateRef<AppOcrResult | undefined>(undefined);
	const [
		visionModelMarkdownResult,
		setVisionModelMarkdownResult,
		visionModelMarkdownResultRef,
	] = useStateRef<AppOcrResult | undefined>(undefined);
	const initDrawCanvas = useCallback(
		async (params: OcrResultInitDrawCanvasParams) => {
			const { selectRect, canvas, captureBoundingBoxInfo } = params;
			captureBoundingBoxInfoRef.current = captureBoundingBoxInfo;
			canvasRef.current = canvas;

			if (!isReady?.(PLUGIN_ID_RAPID_OCR)) {
				return;
			}

			setCurrentOcrResult(undefined);
			setOcrResult(undefined);
			setTranslatorOcrResult(undefined);
			setVisionModelHtmlResult(undefined);
			setVisionModelMarkdownResult(undefined);

			requestIdRef.current++;
			const currentRequestId = requestIdRef.current;

			selectRectRef.current = selectRect;
			monitorScaleFactorRef.current = window.devicePixelRatio;

			let localOcrResult:
				| {
						result: OcrDetectResult;
						ignoreScale: boolean;
				  }
				| undefined;

			if (params.allOcrResult) {
				setOcrResult(params.allOcrResult.ocrResult);
				setTranslatorOcrResult(params.allOcrResult.translatedResult);
				setVisionModelHtmlResult(params.allOcrResult.visionModelHtmlResult);
				setVisionModelMarkdownResult(
					params.allOcrResult.visionModelMarkdownResult,
				);

				let targetOcrResult:
					| (AppOcrResult & { ocrResultType: OcrResultType })
					| undefined;
				switch (params.allOcrResult.currentOcrResultType) {
					case OcrResultType.Ocr:
						if (params.allOcrResult.ocrResult) {
							targetOcrResult = {
								...params.allOcrResult.ocrResult,
								ocrResultType: OcrResultType.Ocr,
							};
						}
						break;
					case OcrResultType.Translated:
						if (params.allOcrResult.translatedResult) {
							targetOcrResult = {
								...params.allOcrResult.translatedResult,
								ocrResultType: OcrResultType.Translated,
							};
						}
						break;
					case OcrResultType.VisionModelHtml:
						if (params.allOcrResult.visionModelHtmlResult) {
							targetOcrResult = {
								...params.allOcrResult.visionModelHtmlResult,
								ocrResultType: OcrResultType.VisionModelHtml,
							};
						}
						break;
					case OcrResultType.VisionModelMarkdown:
						if (params.allOcrResult.visionModelMarkdownResult) {
							targetOcrResult = {
								...params.allOcrResult.visionModelMarkdownResult,
								ocrResultType: OcrResultType.VisionModelMarkdown,
							};
						}
						break;
				}

				if (targetOcrResult) {
					updateOcrTextElements(
						targetOcrResult.result,
						targetOcrResult.ignoreScale,
						targetOcrResult.ocrResultType,
					);
					onOcrDetect?.(targetOcrResult.result);
				}

				return;
			} else {
				try {
					const factor =
						monitorScaleFactorRef.current || window.devicePixelRatio || 1;
					const tempOcrResult = await ocrDetectByCanvas(
						canvas,
						factor,
						getAppSettings()[AppSettingsGroup.SystemScreenshot].ocrDetectAngle,
					);

					if (!tempOcrResult) {
						appError("[ocrDetectByCanvas] ocrDetectByCanvas failed");
						return;
					}

					localOcrResult = {
						result: {
							...tempOcrResult,
							text_blocks: sortTextBlocks(tempOcrResult.text_blocks),
						},
						ignoreScale: false,
					};
				} finally {
					releaseOcrSession();
				}
			}

			if (currentRequestId !== requestIdRef.current || !localOcrResult) {
				return;
			}

			setOcrResult(localOcrResult);
			updateOcrTextElements(
				localOcrResult.result,
				localOcrResult.ignoreScale,
				OcrResultType.Ocr,
			);
			onOcrDetect?.(localOcrResult.result);
		},
		[
			isReady,
			onOcrDetect,
			updateOcrTextElements,
			ocrDetectByCanvas,
			setOcrResult,
			setTranslatorOcrResult,
			setCurrentOcrResult,
			setVisionModelHtmlResult,
			setVisionModelMarkdownResult,
			getAppSettings,
		],
	);

	const initImage = useCallback(
		async (params: OcrResultInitImageParams) => {
			if (!isReady?.(PLUGIN_ID_RAPID_OCR)) {
				return;
			}

			setCurrentOcrResult(undefined);
			setOcrResult(undefined);
			setTranslatorOcrResult(undefined);
			setVisionModelHtmlResult(undefined);
			setVisionModelMarkdownResult(undefined);
			const { canvas } = params;
			canvasRef.current = canvas;

			selectRectRef.current = {
				min_x: 0,
				min_y: 0,
				max_x: canvas.width,
				max_y: canvas.height,
			};
			monitorScaleFactorRef.current = params.monitorScaleFactor;

			let localOcrResult: OcrDetectResult | undefined;
			try {
				const factor =
					monitorScaleFactorRef.current || params.monitorScaleFactor || 1;
				localOcrResult = await ocrDetectByCanvas(
					canvas,
					factor,
					getAppSettings()[AppSettingsGroup.SystemScreenshot].ocrDetectAngle,
				);
			} finally {
				releaseOcrSession();
			}

			if (!localOcrResult) {
				appError("[ocrDetectByCanvas] ocrDetectByCanvas failed");
				return;
			}

			const sortedTextBlocks = sortTextBlocks(localOcrResult.text_blocks);
			setOcrResult({
				result: {
					...localOcrResult,
					text_blocks: sortedTextBlocks,
				},
				ignoreScale: false,
			});
			updateOcrTextElements(
				{
					...localOcrResult,
					text_blocks: sortedTextBlocks,
				},
				false,
				OcrResultType.Ocr,
			);
			onOcrDetect?.({
				...localOcrResult,
				text_blocks: sortedTextBlocks,
			});
		},
		[
			getAppSettings,
			isReady,
			onOcrDetect,
			updateOcrTextElements,
			ocrDetectByCanvas,
			setOcrResult,
			setTranslatorOcrResult,
			setCurrentOcrResult,
			setVisionModelHtmlResult,
			setVisionModelMarkdownResult,
		],
	);

	const selectedTextRef = useRef<OcrBlocksSelectedText | undefined>(undefined);
	const getSelectedText = useCallback((): OcrBlocksSelectedText | undefined => {
		return {
			type: "text",
			text:
				textIframeContainerElementRef.current?.contentWindow
					?.getSelection()
					?.toString()
					.trim() ?? "",
		};
	}, []);

	const menuRef = useRef<Menu>(undefined);
	const createContextMenu = useCallback(async () => {
		if (menuRef.current) {
			const closedMenu = menuRef.current;
			menuRef.current = undefined;
			closedMenu.close();
		}

		if (disabled) {
			return;
		}

		const appWindow = getCurrentWindow();
		const result = await Menu.new({
			items: [
				{
					id: `${appWindow.label}-copySelectedText`,
					text: intl.formatMessage({ id: "draw.copySelectedText" }),
					action: async () => {
						if (!selectedTextRef.current) {
							return;
						}

						if (selectedTextRef.current.type === "visionModelHtml") {
							writeHtmlToClipboard(selectedTextRef.current.text);
						} else {
							writeTextToClipboard(selectedTextRef.current.text);
						}
					},
				},
			],
		});
		menuRef.current = result;

		return result;
	}, [disabled, intl]);

	useEffect(() => {
		const appWindow = getCurrentWindow();
		const unlisten = appWindow.onCloseRequested(async () => {
			if (menuRef.current) {
				await Promise.all([menuRef.current.close()]);
			}
			menuRef.current = undefined;
		});

		return () => {
			unlisten.then((fn) => fn());
			if (menuRef.current) {
				menuRef.current.close();
			}
			menuRef.current = undefined;
		};
	}, []);

	useHotkeysApp(
		getPlatformValue("Ctrl+A", "Meta+A"),
		useCallback((event) => {
			if (!enableRef.current) {
				return;
			}

			event.preventDefault();

			const selection =
				textIframeContainerElementRef.current?.contentWindow?.getSelection();
			const targetElement =
				textIframeContainerElementRef.current?.contentDocument;
			if (containerElementRef.current && selection && targetElement) {
				textIframeContainerElementRef.current?.focus();
				const range = targetElement.createRange();
				range.selectNodeContents(targetElement.body);
				selection.removeAllRanges();
				selection.addRange(range);
			}
		}, []),
		useMemo(
			() => ({
				keyup: false,
				keydown: true,
				preventDefault: true,
			}),
			[],
		),
	);

	const onContextMenu = useCallback(() => {
		selectedTextRef.current = getSelectedText();
		if (selectedTextRef.current?.text.trim()) {
			createContextMenu().then((menu) => {
				menu?.popup();
			});
			return;
		}

		onContextMenuProp?.({
			preventDefault: () => {},
			stopPropagation: () => {},
			clientX: 0,
			clientY: 0,
		} as React.MouseEvent<HTMLDivElement>);
	}, [getSelectedText, onContextMenuProp, createContextMenu]);

	const onDoubleClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
		// 阻止截图双击复制和固定到屏幕双击缩放的操作
		e.preventDefault();
		e.stopPropagation();
	}, []);

	// 避免 iframe 影响元素拖拽
	const [isElementDragging, setIsElementDragging] = useState(false);
	useStateSubscriber(ElementDraggingPublisher, setIsElementDragging);

	useEffect(() => {
		if (disabled || isElementDragging) {
			return;
		}

		const handleMessage = (event: MessageEvent) => {
			const { type } = event.data;

			if (type === "contextMenu") {
				onContextMenu();
			} else if (type === "wheel") {
				const wheelEvent = {
					deltaY: event.data.eventData.deltaY,
					clientX: event.data.eventData.clientX,
					clientY: event.data.eventData.clientY,
					ctrlKey: event.data.eventData.ctrlKey,
					shiftKey: event.data.eventData.shiftKey,
					altKey: event.data.eventData.altKey,
				} as React.WheelEvent<HTMLDivElement>;
				onWheel?.(wheelEvent);
			} else if (type === "keydown" || type === "keyup") {
				// 创建并触发自定义键盘事件
				const keyEvent = new KeyboardEvent(type, {
					key: event.data.key,
					code: event.data.code,
					keyCode: event.data.keyCode,
					ctrlKey: event.data.ctrlKey,
					shiftKey: event.data.shiftKey,
					altKey: event.data.altKey,
					metaKey: event.data.metaKey,
					repeat: event.data.repeat,
					bubbles: true,
					cancelable: true,
				});
				document.dispatchEvent(keyEvent);
			} else if (type === "mousedown") {
				// 重新组装鼠标事件对象，模拟React.MouseEvent
				const mouseEvent = {
					clientX: event.data.clientX,
					clientY: event.data.clientY,
					button: event.data.button,
					buttons: event.data.buttons,
					ctrlKey: event.data.ctrlKey,
					shiftKey: event.data.shiftKey,
					altKey: event.data.altKey,
					metaKey: event.data.metaKey,
					preventDefault: () => {},
					stopPropagation: () => {},
				} as React.MouseEvent<HTMLDivElement>;
				onMouseDown?.(mouseEvent);
			} else if (type === "mousemove") {
				// 重新组装鼠标移动事件对象
				const mouseEvent = {
					clientX: event.data.clientX,
					clientY: event.data.clientY,
					button: event.data.button,
					buttons: event.data.buttons,
					ctrlKey: event.data.ctrlKey,
					shiftKey: event.data.shiftKey,
					altKey: event.data.altKey,
					metaKey: event.data.metaKey,
					preventDefault: () => {},
					stopPropagation: () => {},
				} as React.MouseEvent<HTMLDivElement>;
				onMouseMove?.(mouseEvent);
			} else if (type === "mouseup") {
				// 重新组装鼠标释放事件对象
				const mouseEvent = {
					clientX: event.data.clientX,
					clientY: event.data.clientY,
					button: event.data.button,
					buttons: event.data.buttons,
					ctrlKey: event.data.ctrlKey,
					shiftKey: event.data.shiftKey,
					altKey: event.data.altKey,
					metaKey: event.data.metaKey,
					preventDefault: () => {},
					stopPropagation: () => {},
				} as React.MouseEvent<HTMLDivElement>;
				onMouseUp?.(mouseEvent);
			}
		};

		window.addEventListener("message", handleMessage);

		return () => {
			window.removeEventListener("message", handleMessage);
		};
	}, [
		disabled,
		isElementDragging,
		onContextMenu,
		onMouseDown,
		onMouseMove,
		onMouseUp,
		onWheel,
	]);

	const handleContainerContextMenu = useCallback(
		(event: React.MouseEvent<HTMLDivElement>) => {
			event.preventDefault();
			event.stopPropagation();
		},
		[],
	);

	const convertImageToVisionModelFormat = useCallback(
		async (canvas: HTMLCanvasElement, format: "html" | "markdown") => {
			const visionModelList = await getVisionModelList();
			if (visionModelList.length === 0) {
				message.error(
					intl.formatMessage({ id: "draw.ocrResult.visionModelListEmpty" }),
				);
				return;
			}

			// 获取视觉理解模型
			const selectedVisionModel =
				getAppSettings()[AppSettingsGroup.FunctionOcr].htmlVisionModel;
			let selectedVisionModelIndex = visionModelList.findIndex(
				(model) => model.config.model_name === selectedVisionModel,
			);
			if (selectedVisionModelIndex === -1) {
				selectedVisionModelIndex = 0;
			}
			const modelConfig = visionModelList[selectedVisionModelIndex];

			const hideLoading = message.loading(
				intl.formatMessage({
					id: "draw.ocrResult.convertImageToVisionModelFormatLoading",
				}),
				30,
			);

			// 将图片编码为 base64
			const imageBase64 = canvas.toDataURL("image/webp", 0.7);

			const client = new OpenAI({
				apiKey: modelConfig.config.api_key,
				baseURL: modelConfig.config.api_uri,
				dangerouslyAllowBrowser: true,
				fetch: appFetch,
			});

			if (format === "html") {
				onVisionModelHtmlLoading?.(true);
			} else {
				onVisionModelMarkdownLoading?.(true);
			}

			let formatResult: OcrDetectResult = {
				text_blocks: [
					{
						text: "",
						box_points: [],
						text_score: 0,
					},
				],
				scale_factor: 1,
			};
			try {
				let systemPrompt = "";
				if (format === "html") {
					systemPrompt =
						getAppSettings()[AppSettingsGroup.FunctionOcr]
							.htmlVisionModelSystemPrompt;
				} else {
					systemPrompt =
						getAppSettings()[AppSettingsGroup.FunctionOcr]
							.markdownVisionModelSystemPrompt;
				}

				const streamResponse = await client.chat.completions.create({
					model: modelConfig.config.api_model.replace(CUSTOM_MODEL_PREFIX, ""),
					messages: [
						{
							role: "system",
							content: systemPrompt,
						},
						{
							role: "user",
							content: [
								{
									type: "image_url",
									image_url: {
										url: imageBase64,
									},
								},
								{
									type: "text",
									text: `Convert the image to ${format}`,
								},
							],
						},
					],
					max_completion_tokens:
						getAppSettings()[AppSettingsGroup.SystemChat].maxTokens,
					temperature:
						getAppSettings()[AppSettingsGroup.SystemChat].temperature,
					stream: true,
				});

				for await (const event of streamResponse) {
					if (event.choices.length > 0 && event.choices[0].delta.content) {
						formatResult = {
							text_blocks: [
								{
									text:
										formatResult.text_blocks[0].text +
										event.choices[0].delta.content,
									box_points: [],
									text_score: 0,
								},
							],
							scale_factor: 1,
						};
						if (format === "html") {
							setVisionModelHtmlResult({
								result: formatResult,
								ignoreScale: false,
							});
							updateOcrTextElements(
								formatResult,
								false,
								OcrResultType.VisionModelHtml,
							);
						} else {
							setVisionModelMarkdownResult({
								result: formatResult,
								ignoreScale: false,
							});
							updateOcrTextElements(
								formatResult,
								false,
								OcrResultType.VisionModelMarkdown,
							);
						}
					}
				}
			} catch (error) {
				appError(
					`[convertImageToVisionModelFormat] streamResponse error`,
					error,
				);
				message.error(
					intl.formatMessage({
						id: "draw.ocrResult.convertImageToVisionModelFormatError",
					}),
				);
			}

			hideLoading();
			if (format === "html") {
				onVisionModelHtmlLoading?.(false);
			} else {
				onVisionModelMarkdownLoading?.(false);
			}
		},
		[
			getAppSettings,
			intl,
			message,
			getVisionModelList,
			updateOcrTextElements,
			onVisionModelHtmlLoading,
			setVisionModelHtmlResult,
			onVisionModelMarkdownLoading,
			setVisionModelMarkdownResult,
		],
	);

	const { requestTranslate } = useTranslationRequest(
		useMemo(() => {
			return {
				onComplete: (result, requestId) => {
					if (requestId !== requestIdRef.current || !ocrResultRef.current) {
						return;
					}

					const sourceTextList = ocrResultRef.current.result.text_blocks.map(
						(block) => block.text,
					);
					const translatedTextList = result.map((item) => item.content);
					let resultTextBlocks: string[] = [];
					if (
						sourceTextList.length > translatedTextList.length &&
						getAppSettings()[AppSettingsGroup.FunctionTranslation]
							.optimizeAiTranslationLayout
					) {
						resultTextBlocks = alignTranslatedBySourceProportion(
							sourceTextList,
							translatedTextList,
						);
					} else {
						resultTextBlocks = translatedTextList;
					}

					const translatorOcrResult: AppOcrResult = {
						ignoreScale: ocrResultRef.current.ignoreScale,
						result: {
							...ocrResultRef.current.result,
							text_blocks: ocrResultRef.current.result.text_blocks.map(
								(block, index) => ({
									...block,
									text: resultTextBlocks[index] ?? block.text,
								}),
							),
						},
					};

					setTranslatorOcrResult(translatorOcrResult);
					updateOcrTextElements(
						translatorOcrResult.result,
						translatorOcrResult.ignoreScale,
						OcrResultType.Translated,
					);
				},
				lazyLoad: true,
			};
		}, [
			setTranslatorOcrResult,
			ocrResultRef,
			updateOcrTextElements,
			getAppSettings,
		]),
	);

	const requestTranslateLoadingIdRef = useRef<number | undefined>(undefined);
	useImperativeHandle(
		actionRef,
		() => ({
			init: async (
				params: OcrResultInitDrawCanvasParams | OcrResultInitImageParams,
			) => {
				const hideLoading = message.loading(
					<FormattedMessage id="draw.ocrLoading" />,
					20,
				);

				if ("selectRect" in params) {
					await initDrawCanvas(params);
				} else if ("canvas" in params) {
					await initImage(params);
				}

				hideLoading();
			},
			setEnable,
			setScale,
			clear: () => {
				setTextContainerContent("");
				if (textContainerElementRef.current) {
					textContainerElementRef.current.innerHTML = "";
				}
			},
			getOcrResult: () => {
				return currentOcrResultRef.current;
			},
			getSelectedText,
			startTranslate: async () => {
				if (
					!ocrResultRef.current ||
					ocrResultRef.current.result.text_blocks.length === 0
				) {
					message.error(intl.formatMessage({ id: "draw.ocrResultEmpty" }));
					return;
				}

				if (
					requestTranslateLoadingIdRef.current &&
					requestTranslateLoadingIdRef.current === requestIdRef.current
				) {
					return;
				}

				setTranslatorOcrResult(undefined);

				requestTranslateLoadingIdRef.current = requestIdRef.current;
				const hideLoading = message.loading(
					intl.formatMessage({ id: "draw.ocrResult.translating" }),
					20,
				);
				onTranslateLoading?.(true);

				try {
					await requestTranslate(
						ocrResultRef.current.result.text_blocks.map((block) => block.text),
						requestIdRef.current,
					);
				} catch (error) {
					appError("[OcrResult.startTranslate] requestTranslate error", error);
					message.error(
						intl.formatMessage({ id: "draw.ocrResult.translateError" }),
					);
				}

				hideLoading();
				requestTranslateLoadingIdRef.current = undefined;
				onTranslateLoading?.(false);
			},
			switchOcrResult: (ocrResultType: OcrResultType) => {
				if (ocrResultType === OcrResultType.Ocr && ocrResultRef.current) {
					updateOcrTextElements(
						ocrResultRef.current.result,
						ocrResultRef.current.ignoreScale,
						OcrResultType.Ocr,
						{
							ignoreResetValue: true,
						},
					);
				} else if (
					ocrResultType === OcrResultType.Translated &&
					translatorOcrResultRef.current
				) {
					updateOcrTextElements(
						translatorOcrResultRef.current.result,
						translatorOcrResultRef.current.ignoreScale,
						OcrResultType.Translated,
						{
							ignoreResetValue: true,
						},
					);
				} else if (
					ocrResultType === OcrResultType.VisionModelHtml &&
					visionModelHtmlResultRef.current
				) {
					updateOcrTextElements(
						visionModelHtmlResultRef.current.result,
						visionModelHtmlResultRef.current.ignoreScale,
						OcrResultType.VisionModelHtml,
						{
							ignoreResetValue: true,
						},
					);
				} else if (
					ocrResultType === OcrResultType.VisionModelMarkdown &&
					visionModelMarkdownResultRef.current
				) {
					updateOcrTextElements(
						visionModelMarkdownResultRef.current.result,
						visionModelMarkdownResultRef.current.ignoreScale,
						OcrResultType.VisionModelMarkdown,
					);
				}
			},
			getAllOcrResult: () => {
				return {
					ocrResult: ocrResultRef.current,
					translatedResult: translatorOcrResultRef.current,
					visionModelHtmlResult: visionModelHtmlResultRef.current,
					visionModelMarkdownResult: visionModelMarkdownResultRef.current,
					currentOcrResultType: currentOcrResultRef.current?.ocrResultType,
				};
			},
			convertImageToHtml: async (canvas: HTMLCanvasElement) => {
				return await convertImageToVisionModelFormat(canvas, "html");
			},
			convertImageToMarkdown: async (canvas: HTMLCanvasElement) => {
				return await convertImageToVisionModelFormat(canvas, "markdown");
			},
		}),
		[
			getSelectedText,
			initDrawCanvas,
			initImage,
			message,
			setEnable,
			setScale,
			ocrResultRef,
			requestTranslate,
			setTranslatorOcrResult,
			intl,
			currentOcrResultRef,
			translatorOcrResultRef,
			updateOcrTextElements,
			onTranslateLoading,
			convertImageToVisionModelFormat,
			visionModelHtmlResultRef,
			visionModelMarkdownResultRef,
		],
	);

	useEffect(() => {
		onOcrResultChange?.(ocrResult);
	}, [ocrResult, onOcrResultChange]);
	useEffect(() => {
		onTranslatedResultChange?.(translatorOcrResult);
	}, [translatorOcrResult, onTranslatedResultChange]);
	useEffect(() => {
		onCurrentOcrResultChange?.(currentOcrResult);
	}, [currentOcrResult, onCurrentOcrResultChange]);
	useEffect(() => {
		onVisionModelHtmlResultChange?.(visionModelHtmlResult);
	}, [visionModelHtmlResult, onVisionModelHtmlResultChange]);
	useEffect(() => {
		onVisionModelMarkdownResultChange?.(visionModelMarkdownResult);
	}, [visionModelMarkdownResult, onVisionModelMarkdownResultChange]);

	const enableDrag = !!(onMouseDown && onMouseMove && onMouseUp);

	return (
		<div
			style={{
				zIndex: zIndex,
				position: "fixed",
				top: 0,
				left: 0,
				width: "100%",
				height: "100%",
				...style,
			}}
			className="ocr-result-container"
			data-ocr-result-type={currentOcrResult?.ocrResultType ?? ""}
			ref={containerElementRef}
			onContextMenu={handleContainerContextMenu}
			onWheel={onWheel}
			onMouseDown={onMouseDown}
		>
			<div
				ref={textContainerElementRef}
				style={{
					transformOrigin: "top left",
					position: "absolute",
					pointerEvents: "none",
				}}
				onDoubleClick={onDoubleClick}
				className="ocr-result-text-container"
			></div>
			<div
				className="ocr-result-text-iframe-container"
				ref={textIframeContainerElementWrapRef}
			>
				<iframe
					title="ocr-result-text-iframe"
					ref={textIframeContainerElementRef}
					style={{
						width: "100%",
						height: "100%",
						backgroundColor: "transparent",
						display:
							currentOcrResult?.ocrResultType ===
							OcrResultType.VisionModelMarkdown
								? "none"
								: undefined,
					}}
					className="ocr-result-text-iframe"
					srcDoc={getOcrResultIframeSrcDoc(
						textContainerContent,
						currentOcrResult?.ocrResultType ?? OcrResultType.Ocr,
						enableDrag,
						enableCopy,
						token,
					)}
				/>

				{currentOcrResult?.ocrResultType ===
					OcrResultType.VisionModelMarkdown && (
					<div
						style={{
							width: "100%",
							height: "100%",
							background: token.colorBgContainer,
							overflow: "auto",
							userSelect: "none",
						}}
						onContextMenu={onContextMenu}
						onWheel={onWheel}
						onMouseDown={onMouseDown}
					>
						<MarkdownContent
							content={textContainerContent}
							clipboardContent={textContainerContent}
							darkMode={currentTheme === "dark"}
							disableCodeCard
						/>
					</div>
				)}
			</div>

			<style jsx>{`
                .ocr-result-text-iframe {
                    width: 100%;
                    height: 100%;
                    padding: 0;
                    margin: 0;
                    border: none;
                }

                :global(.ocr-result-container[data-ocr-result-type="ocr"] .ocr-result-text-background-element) {
                    backdrop-filter: blur(2.4px);
                }

                :global(.ocr-result-container[data-ocr-result-type="translated"] .ocr-result-text-background-element) {
                    backdrop-filter: none;
                }

                :global(.ocr-result-text-element) {
                    opacity: 0;
                }

                .ocr-result-text-iframe-container {
                    transform-origin: top left;
				    position: absolute;
				    user-select: none;
                }
            `}</style>
			<style jsx>{`
                .ocr-result-text-iframe-container {
                    pointer-events:
					${
						isElementDragging || disabled || !textContainerContent
							? "none"
							: "auto"
					};
                }
            `}</style>
		</div>
	);
};
