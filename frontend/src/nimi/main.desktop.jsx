import { installNimiShellRuntimeBridge } from "@nimiplatform/kit/shell/renderer/bridge";
import { createDesktopNimiAppSession } from "@nimiplatform/kit/auth/app/desktop";
import { mountWorkspace } from "./mount";

installNimiShellRuntimeBridge();
const unmount = mountWorkspace(createDesktopNimiAppSession(), "desktop");
if (import.meta.hot) import.meta.hot.dispose(unmount);
