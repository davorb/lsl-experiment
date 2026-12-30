import type { ClientMessage, ServerMessage } from '../../shared/protocol';

export class Net {
  private ws: WebSocket | null = null;
  private cancelPending: (() => void) | null = null;
  onMessage: (m: ServerMessage) => void = () => {};
  onClose: () => void = () => {};

  private detachAndClose(ws: WebSocket | null): void {
    if (!ws) return;
    ws.onopen = null;
    ws.onerror = null;
    ws.onclose = null;
    ws.onmessage = null;
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      try { ws.close(); } catch { /* noop */ }
    }
  }

  close(): void {
    this.cancelPending?.();
    this.cancelPending = null;
    this.detachAndClose(this.ws);
    this.ws = null;
  }

  connect(): Promise<void> {
    this.close();

    return new Promise((resolve, reject) => {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(`${proto}://${location.host}/ws`);
      this.ws = ws;
      let settled = false;

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.cancelPending === cancel) this.cancelPending = null;
        this.detachAndClose(ws);
        if (this.ws === ws) this.ws = null;
        reject(err);
      };

      const cancel = () => fail(new Error('Connection attempt cancelled.'));
      this.cancelPending = cancel;

      // A proxy can leave a socket "connecting" forever while the server is down: give up after 4s.
      const timer = setTimeout(() => {
        if (ws.readyState !== WebSocket.OPEN) fail(new Error('Could not reach the server.'));
      }, 4000);

      ws.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.cancelPending === cancel) this.cancelPending = null;
        resolve();
      };
      ws.onerror = () => fail(new Error('Could not reach the server.'));
      ws.onclose = () => {
        clearTimeout(timer);
        if (this.cancelPending === cancel) this.cancelPending = null;
        if (!settled) {
          settled = true;
          if (this.ws === ws) this.ws = null;
          reject(new Error('Connection closed before opening.'));
          return;
        }
        if (this.ws === ws) {
          this.ws = null;
          this.onClose();
        }
      };
      ws.onmessage = (e) => {
        if (this.ws !== ws || typeof e.data !== 'string') return;
        let json: unknown;
        try {
          json = JSON.parse(e.data);
        } catch {
          console.warn('dropped malformed server JSON');
          return;
        }
        if (json && typeof json === 'object' && typeof (json as { type?: unknown }).type === 'string') {
          this.onMessage(json as ServerMessage);
        } else {
          console.warn('dropped malformed server frame');
        }
      };
    });
  }

  send(msg: ClientMessage): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify(msg));
    } catch {
      /* socket closing */
    }
  }
}
