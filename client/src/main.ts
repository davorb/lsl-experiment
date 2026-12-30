import { AgiGame } from './agi/game';
import { Synth } from './agi/sound';
import { Lobby } from './lobby';
import { Net } from './net';
import type { ClientMessage, ServerMessage } from '../../shared/protocol';

const net = new Net();
const synth = new Synth();

function showFatalError(msg: string): void {
  const app = document.getElementById('app');
  if (!app) return;
  const box = document.createElement('div');
  box.id = 'fatal-error';
  const title = document.createElement('h2');
  title.textContent = 'Could not start game';
  const detail = document.createElement('p');
  detail.textContent = msg;
  const reload = document.createElement('button');
  reload.type = 'button';
  reload.textContent = 'Reload';
  reload.onclick = () => location.reload();
  box.append(title, detail, reload);
  app.replaceChildren(box);
}

let joinGen = 0;

const lobby: Lobby = new Lobby(async (name) => {
  const myGen = ++joinGen;
  let serverErrorShown = false;
  lobby.setBusy(true);
  synth.unlock(); // the join click is the user gesture browsers require for audio
  try {
    await net.connect();
  } catch (e) {
    if (myGen !== joinGen) return;
    lobby.showError(e instanceof Error ? e.message : 'Connection failed.');
    return;
  }
  if (myGen !== joinGen) return;
  net.onClose = () => {
    if (!serverErrorShown) lobby.showError('Disconnected from server.');
  };
  // The first reply tells us which engine this room runs.
  net.onMessage = (m) => {
    if (m.type === 'error') {
      serverErrorShown = true;
      lobby.showError(m.message);
      return;
    }
    if (m.type === 'agi_welcome') {
      lobby.destroy();
      new AgiGame(net, synth, m.playerId, m.chat, name || undefined).start().catch((err: unknown) => {
        console.error('AgiGame start failed', err);
        showFatalError(err instanceof Error ? err.message : 'Failed to initialize WebGL renderer.');
      });
    } else if (m.type === 'welcome') {
      lobby.destroy();
      // Buffer messages arriving while the lazy legacy module downloads so nothing is dropped.
      const pending: ServerMessage[] = [];
      let closedEarly = false;
      net.onMessage = (next) => pending.push(next);
      net.onClose = () => { closedEarly = true; };
      import('./game')
        .then(({ Game }) => {
          const game = new Game(net);
          game.begin(m, pending, closedEarly);
        })
        .catch((err: unknown) => {
          console.error('Legacy Game load failed', err);
          showFatalError(err instanceof Error ? err.message : 'Failed to load game module.');
        });
    }
  };
  const hello: ClientMessage = { type: 'hello', name: name || undefined };
  net.send(hello);
});
