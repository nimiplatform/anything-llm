import { createWebNimiAppSession } from "@nimiplatform/kit/auth/app/web";
import { mountWorkspace } from "./mount";

const session = createWebNimiAppSession(__NIMI_APP_WEB_CONFIG__);
const unmount = mountWorkspace(session, "web");
if (import.meta.hot) import.meta.hot.dispose(unmount);
