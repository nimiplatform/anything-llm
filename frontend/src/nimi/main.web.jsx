import { mountAnythingLlm } from "./mount";

const unmount = mountAnythingLlm({ carrier: "web" });
if (import.meta.hot) import.meta.hot.dispose(unmount);
