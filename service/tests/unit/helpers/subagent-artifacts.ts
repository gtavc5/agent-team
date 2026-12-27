export const sessionMessage = (id: string, parentId: string | null, message: object) => ({
  type: "message",
  id,
  parentId,
  message,
});
