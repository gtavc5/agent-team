import tls from "node:tls";

// Public test credentials for loopback servers only.
const key = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgxLwv+mMoar7etZz1
yyxvGGV7UNvJs+h7YJGgepoxNcKhRANCAARAJCsGqbqfYxOeq6EwYlpAzYQwKcY4
TMbVSBcBVydVZwhJXeEZ8e4HvtCvPPVdeikb5BQyYchqbl99W7cDpHiA
-----END PRIVATE KEY-----
`;
const cert = `-----BEGIN CERTIFICATE-----
MIIBmDCCAT+gAwIBAgIUDSxi06uCDso4rfQgesK4cJYaq5swCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTIwMDEwMTAwMDAwMFoXDTQwMDEwMTAw
MDAwMFowFDESMBAGA1UEAwwJbG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAEQCQrBqm6n2MTnquhMGJaQM2EMCnGOEzG1UgXAVcnVWcISV3hGfHuB77Q
rzz1XXopG+QUMmHIam5ffVu3A6R4gKNvMG0wHQYDVR0OBBYEFGREKrtxBTLkfRtc
BijhiArFapQJMB8GA1UdIwQYMBaAFGREKrtxBTLkfRtcBijhiArFapQJMA8GA1Ud
EwEB/wQFMAMBAf8wGgYDVR0RBBMwEYIJbG9jYWxob3N0hwR/AAABMAoGCCqGSM49
BAMCA0cAMEQCIDKrXAGENYGDSb4PJUQHLAwITS71Db5qcFmCL3VCKAsgAiAj6PYH
JAQ8pt9jK/wxfxzCbCCt73PGTGJzOXlHlRVPQg==
-----END CERTIFICATE-----
`;
export const credentials = { key, cert };
const empty = Buffer.alloc(0);
export function frame(type: number, flags: number, streamId = 0, payload: Buffer = empty): Buffer {
  const header = Buffer.alloc(9);
  header.writeUIntBE(payload.length, 0, 3);
  header[3] = type;
  header[4] = flags;
  header.writeUInt32BE(streamId, 5);
  return Buffer.concat([header, payload]);
}

// Minimal wire peer for behavior Node's normal server API can't produce: suppress
// automatic PING ACKs or send RST_STREAM without first ending the response.
function rawH2(
  socket: tls.TLSSocket,
  onFrame: (type: number, streamId: number, payload: Buffer) => void,
) {
  socket.on("error", () => {});
  socket.write(frame(4, 0)); // SETTINGS
  let input = empty;
  let seenPreface = false;
  socket.on("data", (chunk: Buffer) => {
    input = Buffer.concat([input, chunk]);
    if (!seenPreface) {
      if (input.length < 24) return;
      seenPreface = true;
      input = input.subarray(24);
    }
    while (input.length >= 9) {
      const size = input.readUIntBE(0, 3) + 9;
      if (input.length < size) break;
      const type = input[3];
      if (type === 4 && input[4] === 0) socket.write(frame(4, 1)); // SETTINGS ACK
      onFrame(type, input.readUInt32BE(5), input.subarray(9, size));
      input = input.subarray(size);
    }
  });
}

export function rawH2Server(
  onFrame: (socket: tls.TLSSocket, type: number, streamId: number, payload: Buffer) => void,
) {
  return tls.createServer({ ...credentials, ALPNProtocols: ["h2"] }, (socket) => {
    rawH2(socket, (type, streamId, payload) => onFrame(socket, type, streamId, payload));
  });
}
