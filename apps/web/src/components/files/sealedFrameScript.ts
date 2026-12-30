/** SealedFrame's only inline script. The hosted build's content security policy lists its hash. */
export const SEALED_FRAME_SCRIPT = `function postToPage(m){document.querySelector("iframe").contentWindow.postMessage(m,"*")}`;
