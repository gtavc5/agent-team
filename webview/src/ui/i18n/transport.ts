import { translate } from "./locale";
export const transportMessages = {
  steerDisconnected: {
    en: "Not connected. The steer request was not sent.",
    "zh-CN": "未连接。未发送插入当前轮次的请求。",
  },
  reconnectRetry: {
    en: "Not connected. Reconnect and try again.",
    "zh-CN": "未连接。请重新连接后再试。",
  },
  deliveryUnconfirmed: {
    en: "Delivery is unconfirmed. Check the conversation before sending again.",
    "zh-CN": "尚未确认送达。请先查看会话，再决定是否重发。",
  },
  deliveryNotSent: {
    en: "Not connected: the message was not sent. You can retry.",
    "zh-CN": "尚未连接，消息未发送。你可以重试。",
  },
};
export const transportText = (key: keyof typeof transportMessages) =>
  translate(transportMessages, key);
