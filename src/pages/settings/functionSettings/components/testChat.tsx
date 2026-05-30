import { ModalForm } from "@ant-design/pro-form";
import { Alert, Spin, theme } from "antd";
import type React from "react";
import { useCallback, useState } from "react";
import { FormattedMessage } from "react-intl";
import { TestChatIcon } from "@/components/icons";
import { AppSettingsPublisher } from "@/contexts/appSettingsActionContext";
import { useStateSubscriber } from "@/hooks/useStateSubscriber";
import { AppSettingsGroup, type ChatApiConfig } from "@/types/appSettings";
import { appError } from "@/utils/log";


export const TestChat: React.FC<{ config: ChatApiConfig }> = ({ config }) => {
	const { token } = theme.useToken();
	const [result, setResult] = useState("");
	const [loading, setLoading] = useState(false);

	const [getAppSettings] = useStateSubscriber(AppSettingsPublisher, undefined);

	const handleTest = useCallback(async () => {
		setLoading(true);
		setResult("");
		try {
			const apiBase = config.api_uri.replace(/\/v1\/?$/, "").replace(/\/$/, "");
			const fetchUrl = `${apiBase}/api/chat`;
			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), 30000);

			const response = await fetch(fetchUrl, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					...(config.api_key
						? { Authorization: `Bearer ${config.api_key}` }
						: {}),
				},
				body: JSON.stringify({
					model: config.api_model,
					messages: [{ role: "user", content: 'Say "Hello, world!"' }],
					stream: false,
					think: config.support_thinking,
					options: {
						temperature:
							getAppSettings()[AppSettingsGroup.SystemChat].temperature,
						num_predict: 100,
					},
				}),
				signal: controller.signal,
			});

			clearTimeout(timeout);

			if (!response.ok) {
				const errText = await response.text();
				setResult(`Error ${response.status}: ${errText}`);
				setLoading(false);
				return;
			}

			const data = await response.json();
			const content = data?.message?.content || "";
			const thinking = data?.message?.thinking || "";

			if (thinking && content) {
				setResult(`[Thinking]\n${thinking}\n\n[Answer]\n${content}`);
			} else if (content) {
				setResult(content);
			} else if (thinking) {
				setResult(`[Thinking]\n${thinking}`);
			} else {
				setResult("Connected successfully, but no content returned.");
			}
		} catch (error) {
			appError("[handleTest] error", error);
			const errMsg =
				error instanceof Error ? error.message : String(error);
			if (errMsg.includes("abort") || errMsg.includes("cancel")) {
				setResult("Error: Request timed out (30s)");
			} else {
				setResult(`Error: ${errMsg}`);
			}
		}

		setLoading(false);
	}, [config.api_key, config.api_model, config.api_uri, config.support_thinking, getAppSettings]);

	return (
		<ModalForm
			title="Test Chat"
			trigger={
				<span
					onClick={handleTest}
					className="anticon ant-pro-form-list-action-icon"
				>
					<TestChatIcon />
				</span>
			}
			onFinish={async () => {
				return true;
			}}
		>
			<Alert
				type="info"
				message={
					<FormattedMessage
						id="settings.functionSettings.chatSettings.testPrompt"
						values={{
							prompt: '"Say "Hello, world!""',
						}}
					/>
				}
				style={{ marginBottom: token.margin }}
			/>
			<Spin spinning={loading}>
				<div style={{ display: "inline-block", whiteSpace: "pre-wrap" }}>
					{result}
				</div>
			</Spin>
		</ModalForm>
	);
};
