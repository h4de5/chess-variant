import QR from "qrcode";
import LZString from "lz-string";
import jsQR from "jsqr";

const canvas = document.getElementById("canvas");
const ctx = canvas.getContext("2d");
const overlay = document.getElementById("overlay");
const overlayContent = document.getElementById("overlayContent");

const WIDTH = canvas.width;
const HEIGHT = canvas.height;

const BOARD_X = 20;
const BOARD_Y = 20;
const SQ = 70;
const BOARD = SQ * 8;

const PANEL_X = 600;
const PANEL_Y = 20;
const PANEL_W = 180;
const PANEL_H = 560;

const LIGHT_SQ = "#ffffff";
const DARK_SQ = "#cccccc";

const ARROW_R = 15;

const GLYPH = { K: "\u265A", Q: "\u265B", R: "\u265C", B: "\u265D", N: "\u265E", P: "\u265F" };
const VALUES = { P: 100, N: 320, B: 330, R: 500, Q: 900, K: 0 };
const MATE = 100000;

const START_HOLE = 9;

let state;
let mode = "computer";
let computerColor = "b";
let selected = null;
let legalTargets = [];
let legalActions = [];
let lastMove = null;
let pendingPromotion = null;
let pendingSlidePromotion = null;
let gameOver = false;
let resultVisible = false;
let statusText = "";
let moveLog = [];
let undoStack = [];
let positionCounts = new Map();
let computerThinking = false;
let buttons = [];
let gameToken = 0;
let hoveredArrow = null;

// ---------- online state ----------

let onlineRole = null; // "host" | "guest"
let myColor = null; // "w" | "b"
let peer = null;
let dataChannel = null;
let onlineOpen = false;
let onlineReady = false;
let applyingRemote = false;
let onlinePending = null; // {kind:"offer"} | {kind:"answer", payload} | null
let onlineConnectWatchdog = null;
let onlineConnectWaiting = false;
let myPublicIp = null;
let onlineSameIp = false;
let shareCode = "";
let scannerStream = null;
let scannerTimer = null;
let scannerActive = false;

const inside = (r, c) => r >= 0 && r < 8 && c >= 0 && c < 8;
const rowOf = (i) => Math.floor(i / 8);
const colOf = (i) => i % 8;
const other = (color) => (color === "w" ? "b" : "w");
const squareName = (i) => "abcdefgh"[colOf(i)] + (8 - rowOf(i));

// ---------- tile geometry ----------

const tileOf = (i) => Math.floor(rowOf(i) / 2) * 4 + Math.floor(colOf(i) / 2);
const isHoleSquare = (st, i) => tileOf(i) === st.hole;
const tileOrigin = (t) => ({ r: Math.floor(t / 4) * 2, c: (t % 4) * 2 });

function tileSquares(t) {
  const o = tileOrigin(t);
  const i = o.r * 8 + o.c;
  return [i, i + 1, i + 8, i + 9];
}

// ---------- board & state ----------

function initialBoard() {
  const back = ["R", "N", "B", "Q", "K", "B", "N", "R"];
  const board = new Array(64).fill(null);
  for (let c = 0; c < 8; c++) {
    board[c] = "b" + back[c];
    board[8 + c] = "bP";
    board[48 + c] = "wP";
    board[56 + c] = "w" + back[c];
  }
  return board;
}

function createState() {
  return {
    board: initialBoard(),
    turn: "w",
    castling: { wK: true, wQ: true, bK: true, bQ: true },
    ep: null,
    halfmove: 0,
    fullmove: 1,
    hole: START_HOLE,
    history: [],
  };
}

// ---------- move generation ----------

function addPromotions(moves, from, to) {
  for (const pr of ["Q", "R", "B", "N"]) moves.push({ kind: "move", from, to, promotion: pr });
}

function pseudoMoves(st, color) {
  const b = st.board;
  const moves = [];

  for (let i = 0; i < 64; i++) {
    const p = b[i];
    if (!p || p[0] !== color || isHoleSquare(st, i)) continue;
    const r = rowOf(i);
    const c = colOf(i);
    const t = p[1];

    if (t === "P") {
      const dir = color === "w" ? -1 : 1;
      const startRow = color === "w" ? 6 : 1;
      const promoRow = color === "w" ? 0 : 7;
      const one = r + dir;

      if (inside(one, c)) {
        const to = one * 8 + c;
        if (!isHoleSquare(st, to) && !b[to]) {
          if (one === promoRow) {
            addPromotions(moves, i, to);
          } else {
            moves.push({ kind: "move", from: i, to });
            const two = r + 2 * dir;
            if (r === startRow) {
              const to2 = two * 8 + c;
              if (!isHoleSquare(st, to2) && !b[to2]) moves.push({ kind: "move", from: i, to: to2 });
            }
          }
        }
      }

      for (const dc of [-1, 1]) {
        const nc = c + dc;
        if (!inside(one, nc)) continue;
        const to = one * 8 + nc;
        if (isHoleSquare(st, to)) continue;
        if (b[to] && b[to][0] !== color) {
          if (one === promoRow) addPromotions(moves, i, to);
          else moves.push({ kind: "move", from: i, to });
        } else if (!b[to] && st.ep === to) {
          moves.push({ kind: "move", from: i, to, enPassant: true });
        }
      }
    } else if (t === "N") {
      for (const [dr, dc] of [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]]) {
        const nr = r + dr;
        const nc = c + dc;
        if (!inside(nr, nc)) continue;
        const to = nr * 8 + nc;
        if (isHoleSquare(st, to)) continue;
        if (!b[to] || b[to][0] !== color) moves.push({ kind: "move", from: i, to });
      }
    } else if (t === "K") {
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          if (!dr && !dc) continue;
          const nr = r + dr;
          const nc = c + dc;
          if (!inside(nr, nc)) continue;
          const to = nr * 8 + nc;
          if (isHoleSquare(st, to)) continue;
          if (!b[to] || b[to][0] !== color) moves.push({ kind: "move", from: i, to });
        }
      }
      addCastling(st, color, moves);
    } else {
      const dirs = [];
      if (t === "R" || t === "Q") dirs.push([-1, 0], [1, 0], [0, -1], [0, 1]);
      if (t === "B" || t === "Q") dirs.push([-1, -1], [-1, 1], [1, -1], [1, 1]);
      for (const [dr, dc] of dirs) {
        let nr = r + dr;
        let nc = c + dc;
        while (inside(nr, nc)) {
          const to = nr * 8 + nc;
          if (isHoleSquare(st, to)) break;
          if (!b[to]) {
            moves.push({ kind: "move", from: i, to });
          } else {
            if (b[to][0] !== color) moves.push({ kind: "move", from: i, to });
            break;
          }
          nr += dr;
          nc += dc;
        }
      }
    }
  }
  return moves;
}

function addCastling(st, color, moves) {
  const b = st.board;
  const enemy = other(color);
  const clear = (i) => !b[i] && !isHoleSquare(st, i);
  if (color === "w") {
    if (st.castling.wK && b[63] === "wR" && clear(61) && clear(62) &&
      !isSquareAttacked(st, 60, enemy) && !isSquareAttacked(st, 61, enemy) && !isSquareAttacked(st, 62, enemy)) {
      moves.push({ kind: "move", from: 60, to: 62, castle: "K" });
    }
    if (st.castling.wQ && b[56] === "wR" && clear(57) && clear(58) && clear(59) &&
      !isSquareAttacked(st, 60, enemy) && !isSquareAttacked(st, 59, enemy) && !isSquareAttacked(st, 58, enemy)) {
      moves.push({ kind: "move", from: 60, to: 58, castle: "Q" });
    }
  } else {
    if (st.castling.bK && b[7] === "bR" && clear(5) && clear(6) &&
      !isSquareAttacked(st, 4, enemy) && !isSquareAttacked(st, 5, enemy) && !isSquareAttacked(st, 6, enemy)) {
      moves.push({ kind: "move", from: 4, to: 6, castle: "K" });
    }
    if (st.castling.bQ && b[0] === "bR" && clear(1) && clear(2) && clear(3) &&
      !isSquareAttacked(st, 4, enemy) && !isSquareAttacked(st, 3, enemy) && !isSquareAttacked(st, 2, enemy)) {
      moves.push({ kind: "move", from: 4, to: 2, castle: "Q" });
    }
  }
}

function pseudoSlides(st) {
  const res = [];
  const tr = Math.floor(st.hole / 4);
  const tc = st.hole % 4;
  for (const [dr, dc] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
    const nr = tr + dr;
    const nc = tc + dc;
    if (nr < 0 || nr > 3 || nc < 0 || nc > 3) continue;
    const fromTile = nr * 4 + nc;
    const offset = -dr * 16 - dc * 2;
    res.push(buildSlide(st, fromTile, st.hole, offset));
  }
  return res;
}

function buildSlide(st, fromTile, toTile, offset) {
  const promotions = [];
  for (const src of tileSquares(fromTile)) {
    const p = st.board[src];
    if (!p || p[1] !== "P") continue;
    const dest = src + offset;
    const promoRow = p[0] === "w" ? 0 : 7;
    if (rowOf(dest) === promoRow) promotions.push({ idx: dest, color: p[0], type: "Q" });
  }
  return { kind: "slide", fromTile, toTile, offset, promotions };
}

function isSquareAttacked(st, idx, by) {
  const b = st.board;
  const r = rowOf(idx);
  const c = colOf(idx);

  const pr = by === "w" ? r + 1 : r - 1;
  for (const dc of [-1, 1]) {
    if (inside(pr, c + dc) && b[pr * 8 + c + dc] === by + "P") return true;
  }

  for (const [dr, dc] of [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]]) {
    const nr = r + dr;
    const nc = c + dc;
    if (inside(nr, nc) && b[nr * 8 + nc] === by + "N") return true;
  }

  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      if (!dr && !dc) continue;
      const nr = r + dr;
      const nc = c + dc;
      if (!inside(nr, nc)) continue;
      if (b[nr * 8 + nc] === by + "K") return true;
    }
  }

  for (const [dr, dc] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
    let nr = r + dr;
    let nc = c + dc;
    while (inside(nr, nc)) {
      if (isHoleSquare(st, nr * 8 + nc)) break;
      const p = b[nr * 8 + nc];
      if (p) {
        if (p[0] === by && (p[1] === "R" || p[1] === "Q")) return true;
        break;
      }
      nr += dr;
      nc += dc;
    }
  }

  for (const [dr, dc] of [[-1, -1], [-1, 1], [1, -1], [1, 1]]) {
    let nr = r + dr;
    let nc = c + dc;
    while (inside(nr, nc)) {
      if (isHoleSquare(st, nr * 8 + nc)) break;
      const p = b[nr * 8 + nc];
      if (p) {
        if (p[0] === by && (p[1] === "B" || p[1] === "Q")) return true;
        break;
      }
      nr += dr;
      nc += dc;
    }
  }

  return false;
}

function findKing(b, color) {
  const target = color + "K";
  for (let i = 0; i < 64; i++) if (b[i] === target) return i;
  return -1;
}

function inCheck(st, color) {
  const k = findKing(st.board, color);
  return k >= 0 && isSquareAttacked(st, k, other(color));
}

function legalMoves(st, color) {
  const res = [];
  for (const m of pseudoMoves(st, color)) {
    makeMove(st, m);
    if (!inCheck(st, color)) res.push(m);
    unmakeMove(st);
  }
  for (const m of pseudoSlides(st)) {
    makeMove(st, m);
    if (!inCheck(st, color)) res.push(m);
    unmakeMove(st);
  }
  return res;
}

// ---------- make / unmake ----------

function makeMove(st, move) {
  const undo = {
    board: st.board.slice(),
    turn: st.turn,
    castling: { ...st.castling },
    ep: st.ep,
    halfmove: st.halfmove,
    fullmove: st.fullmove,
    hole: st.hole,
  };

  if (move.kind === "slide") {
    makeSlide(st, move);
    st.history.push(undo);
    return undo;
  }

  const b = st.board;
  const piece = b[move.from];
  const color = piece[0];
  const type = piece[1];
  let captured = b[move.to];

  b[move.from] = null;

  if (move.enPassant) {
    const capIdx = move.to + (color === "w" ? 8 : -8);
    captured = b[capIdx];
    b[capIdx] = null;
  }

  if (move.castle) {
    const row = rowOf(move.from);
    if (move.castle === "K") {
      b[row * 8 + 5] = b[row * 8 + 7];
      b[row * 8 + 7] = null;
    } else {
      b[row * 8 + 3] = b[row * 8 + 0];
      b[row * 8 + 0] = null;
    }
  }

  b[move.to] = move.promotion ? color + move.promotion : piece;

  const rights = st.castling;
  if (type === "K") {
    if (color === "w") {
      rights.wK = false;
      rights.wQ = false;
    } else {
      rights.bK = false;
      rights.bQ = false;
    }
  }
  if (type === "R") {
    if (move.from === 63) rights.wK = false;
    if (move.from === 56) rights.wQ = false;
    if (move.from === 7) rights.bK = false;
    if (move.from === 0) rights.bQ = false;
  }
  if (move.to === 63) rights.wK = false;
  if (move.to === 56) rights.wQ = false;
  if (move.to === 7) rights.bK = false;
  if (move.to === 0) rights.bQ = false;

  st.ep = type === "P" && Math.abs(move.to - move.from) === 16 ? (move.from + move.to) / 2 : null;
  if (type === "P" || captured) st.halfmove = 0;
  else st.halfmove++;
  st.turn = other(color);
  if (color === "b") st.fullmove++;
  st.history.push(undo);
  return undo;
}

function makeSlide(st, move) {
  const b = st.board;
  const mover = st.turn;
  const srcs = tileSquares(move.fromTile);
  const moved = srcs.map((i) => b[i]);
  for (const i of srcs) b[i] = null;

  let pawnMoved = false;
  for (let k = 0; k < 4; k++) {
    let p = moved[k];
    if (!p) continue;
    const dest = srcs[k] + move.offset;
    if (p[1] === "P") {
      pawnMoved = true;
      const promoRow = p[0] === "w" ? 0 : 7;
      if (rowOf(dest) === promoRow) {
        const entry = move.promotions && move.promotions.find((x) => x.idx === dest);
        p = p[0] + (entry && entry.type ? entry.type : "Q");
      }
    }
    b[dest] = p;
  }

  const rights = st.castling;
  for (let k = 0; k < 4; k++) {
    const p = moved[k];
    if (!p) continue;
    const src = srcs[k];
    if (p[1] === "K") {
      if (p[0] === "w") {
        rights.wK = false;
        rights.wQ = false;
      } else {
        rights.bK = false;
        rights.bQ = false;
      }
    } else if (p[1] === "R") {
      if (src === 63) rights.wK = false;
      if (src === 56) rights.wQ = false;
      if (src === 7) rights.bK = false;
      if (src === 0) rights.bQ = false;
    }
  }

  st.hole = move.fromTile;
  st.ep = null;
  st.halfmove = pawnMoved ? 0 : st.halfmove + 1;
  st.turn = other(mover);
  if (mover === "b") st.fullmove++;
}

function unmakeMove(st) {
  const undo = st.history.pop();
  if (!undo) return;
  st.board = undo.board;
  st.turn = undo.turn;
  st.castling = undo.castling;
  st.ep = undo.ep;
  st.halfmove = undo.halfmove;
  st.fullmove = undo.fullmove;
  st.hole = undo.hole;
}

// ---------- serialization (undo / remote) ----------

function cloneState(st) {
  return {
    board: st.board.slice(),
    turn: st.turn,
    castling: { ...st.castling },
    ep: st.ep,
    halfmove: st.halfmove,
    fullmove: st.fullmove,
    hole: st.hole,
    history: [],
  };
}

function cloneMove(move) {
  if (!move) return null;
  const copy = { ...move };
  if (move.promotions) copy.promotions = move.promotions.map((p) => ({ ...p }));
  return copy;
}

function captureUndo(actor) {
  return {
    state: cloneState(state),
    moveLog: moveLog.slice(),
    positionCounts: new Map(positionCounts),
    lastMove: cloneMove(lastMove),
    actor,
  };
}

// ---------- game status ----------

function positionKey(st) {
  return st.board.map((p) => p || ".").join("") + st.turn +
    (st.castling.wK ? "K" : "") + (st.castling.wQ ? "Q" : "") +
    (st.castling.bK ? "k" : "") + (st.castling.bQ ? "q" : "") +
    (st.ep === null ? "-" : st.ep) + "h" + st.hole;
}

function recordPosition() {
  const key = positionKey(state);
  positionCounts.set(key, (positionCounts.get(key) || 0) + 1);
}

function insufficientMaterial(b) {
  const pieces = [];
  for (let i = 0; i < 64; i++) {
    const p = b[i];
    if (!p) continue;
    if (p[1] === "P" || p[1] === "R" || p[1] === "Q") return false;
    if (p[1] === "B" || p[1] === "N") pieces.push(p[1]);
  }
  return pieces.length <= 1;
}

function moveLabel(move) {
  if (move.kind === "slide") {
    const o = tileOrigin(move.fromTile);
    return "L" + (move.fromTile + 1) + "->" + (move.toTile + 1) + " (" + "abcdefgh"[o.c] + (8 - o.r) + ")";
  }
  if (move.castle === "K") return "O-O";
  if (move.castle === "Q") return "O-O-O";
  const cap = move.enPassant || !!state.board[move.to];
  let s = squareName(move.from) + (cap ? "x" : "-") + squareName(move.to);
  if (move.promotion) s += "=" + move.promotion;
  return s;
}

function refreshLegal() {
  legalActions = legalMoves(state, state.turn);
}

function updateStatus() {
  statusText = "";

  if (legalActions.length === 0) {
    gameOver = true;
    if (inCheck(state, state.turn)) {
      const winner = state.turn === "w" ? "Schwarz" : "Wei\u00df";
      statusText = "Schachmatt";
      showResult("Schachmatt", winner + " gewinnt.");
    } else {
      statusText = "Patt";
      showResult("Remis", "Patt \u2013 keine legalen Aktionen.");
    }
    return;
  }

  if (state.halfmove >= 100) {
    gameOver = true;
    statusText = "Remis";
    showResult("Remis", "50-Z\u00fcge-Regel.");
    return;
  }
  if (insufficientMaterial(state.board)) {
    gameOver = true;
    statusText = "Remis";
    showResult("Remis", "Unzureichendes Material.");
    return;
  }
  if ((positionCounts.get(positionKey(state)) || 0) >= 3) {
    gameOver = true;
    statusText = "Remis";
    showResult("Remis", "Dreifache Stellungswiederholung.");
    return;
  }
  if (inCheck(state, state.turn)) statusText = "Schach!";
}

// ---------- game flow ----------

function startGame(newMode) {
  mode = newMode || mode;
  gameToken++;
  state = createState();
  selected = null;
  legalTargets = [];
  lastMove = null;
  pendingPromotion = null;
  pendingSlidePromotion = null;
  gameOver = false;
  resultVisible = false;
  statusText = "";
  moveLog = [];
  undoStack = [];
  computerThinking = false;
  hoveredArrow = null;
  positionCounts = new Map();
  recordPosition();
  refreshLegal();
  overlay.classList.remove("visible");
  render();
}

function showMenu() {
  gameOver = true;
  resultVisible = false;
  if (mode === "online") {
    statusText = onlineOpen ? "Gegner verlassen hat." : "";
  }
  overlayContent.innerHTML =
    "<h1>Pl\u00e4ttchen-Schach</h1>" +
    "<p>Schach mit 2\u00d72-Pl\u00e4ttchen und einem Loch.</p>" +
    '<p class="hint">Figuren normal ziehen oder ein Pl\u00e4ttchen neben dem Loch mit den Pfeilen am Loch hineinschieben. Das Loch wandert mit.</p>' +
    '<p class="hint xkcd">Inspiriert von <a href="https://xkcd.com/3139/" target="_blank" rel="noopener">xkcd #3139</a></p>' +
    '<div class="buttons">' +
    '<button data-mode="computer">Gegen Computer</button>' +
    '<button data-mode="player" class="secondary">2 Spieler</button>' +
    '<button data-action="online" class="secondary">2 Spieler online</button>' +
    "</div>";
  overlay.classList.add("visible");
}

function showResult(title, text) {
  resultVisible = true;
  let buttonsHtml;
  if (mode === "online" && onlineRole === "host") {
    buttonsHtml =
      '<button data-action="again">Nochmal</button>' +
      '<button data-action="close" class="secondary">Schlie\u00dfen</button>' +
      '<button data-action="menu" class="secondary">Men\u00fc</button>';
  } else if (mode === "online") {
    buttonsHtml =
      '<button data-action="close" class="secondary">Gegner wartet auf Neustart</button>' +
      '<button data-action="menu" class="secondary">Men\u00fc</button>';
  } else {
    buttonsHtml =
      '<button data-action="again">Nochmal</button>' +
      '<button data-action="close" class="secondary">Schlie\u00dfen</button>' +
      '<button data-action="menu" class="secondary">Men\u00fc</button>';
  }
  overlayContent.innerHTML =
    "<h1>" + title + "</h1>" +
    "<p>" + text + "</p>" +
    '<div class="buttons">' + buttonsHtml + "</div>";
  overlay.classList.add("visible");
}

function closeResult() {
  resultVisible = false;
  overlay.classList.remove("visible");
  render();
}

function humanCanAct() {
  if (gameOver || computerThinking) return false;
  if (pendingPromotion || pendingSlidePromotion) return false;
  if (mode === "computer" && state.turn === computerColor) return false;
  if (mode === "online") return onlineOpen && state.turn === myColor;
  return true;
}

function applyMove(move) {
  const label = moveLabel(move);
  const actor = mode === "computer" && state.turn === computerColor ? "computer" : "human";
  undoStack.push(captureUndo(actor));
  makeMove(state, move);
  moveLog.push(label);
  lastMove = move;
  selected = null;
  legalTargets = [];
  pendingPromotion = null;
  pendingSlidePromotion = null;
  hoveredArrow = null;
  recordPosition();
  refreshLegal();
  updateStatus();
  render();
  if (!gameOver && mode === "computer" && state.turn === computerColor) scheduleComputer();
  if (mode === "online" && !applyingRemote && onlineOpen && dataChannel && dataChannel.readyState === "open" && !gameOver) {
    dataChannel.send(JSON.stringify({ t: "move", move: cloneMove(move) }));
  }
}

function applyRemoteMove(move) {
  applyingRemote = true;
  try {
    applyMove(move);
  } finally {
    applyingRemote = false;
  }
}

function undoOne() {
  const snap = undoStack.pop();
  if (!snap) return false;
  gameToken++;
  state = cloneState(snap.state);
  moveLog = snap.moveLog;
  positionCounts = new Map(snap.positionCounts);
  lastMove = snap.lastMove;
  selected = null;
  legalTargets = [];
  pendingPromotion = null;
  pendingSlidePromotion = null;
  computerThinking = false;
  hoveredArrow = null;
  canvas.style.cursor = "default";
  resultVisible = false;
  overlay.classList.remove("visible");
  gameOver = false;
  refreshLegal();
  updateStatus();
  render();
  return true;
}

function undoMove() {
  if (pendingPromotion || pendingSlidePromotion) return;
  if (mode === "online") return;
  if (!undoStack.length) return;
  const top = undoStack[undoStack.length - 1];
  if (mode === "computer" && top.actor === "computer") {
    undoOne();
    const next = undoStack[undoStack.length - 1];
    if (next && next.actor === "human") undoOne();
  } else {
    undoOne();
  }
}

function requestSlide(slide) {
  const own = slide.promotions.filter((p) => p.color === state.turn);
  if (own.length) {
    pendingSlidePromotion = { slide, queue: own, current: 0 };
    render();
  } else {
    applyMove(slide);
  }
}

function applySlidePromotion(type) {
  const info = pendingSlidePromotion;
  info.queue[info.current].type = type;
  info.current++;
  if (info.current >= info.queue.length) {
    const slide = info.slide;
    pendingSlidePromotion = null;
    applyMove(slide);
  } else {
    render();
  }
}

function scheduleComputer() {
  computerThinking = true;
  render();
  const token = gameToken;
  setTimeout(() => {
    if (token !== gameToken) return;
    computerThinking = false;
    if (gameOver || state.turn !== computerColor) {
      render();
      return;
    }
    const best = chooseComputerMove();
    if (best) applyMove(best);
    else {
      updateStatus();
      render();
    }
  }, 280);
}

// ---------- simple AI ----------

function evaluate(b) {
  let score = 0;
  for (let i = 0; i < 64; i++) {
    const p = b[i];
    if (!p) continue;
    const sign = p[0] === "w" ? 1 : -1;
    const r = rowOf(i);
    const c = colOf(i);
    let v = VALUES[p[1]];
    const centerDist = Math.abs(3.5 - r) + Math.abs(3.5 - c);
    if (p[1] === "N" || p[1] === "B") v += Math.round((7 - centerDist) * 3);
    if (p[1] === "P") v += (p[0] === "w" ? 6 - r : r - 1) * 4;
    score += sign * v;
  }
  return score;
}

function chooseComputerMove() {
  const color = computerColor;
  const maximizing = color === "w";
  const moves = legalMoves(state, color);
  if (moves.length === 0) return null;
  if (Math.random() < 0.1) return moves[Math.floor(Math.random() * moves.length)];

  let bestVal = maximizing ? -Infinity : Infinity;
  let bestMoves = [];
  const results = [];
  let hasNonRepeat = false;

  for (const m of moves) {
    makeMove(state, m);
    const key = positionKey(state);
    const selfRepeat = (positionCounts.get(key) || 0) >= 2;
    let val;
    const replies = legalMoves(state, other(color));
    if (replies.length === 0) {
      val = inCheck(state, other(color)) ? (maximizing ? MATE : -MATE) : 0;
    } else if (selfRepeat) {
      val = 0;
    } else {
      const opponentMax = other(color) === "w";
      let pick = opponentMax ? -Infinity : Infinity;
      for (const r of replies) {
        makeMove(state, r);
        const rKey = positionKey(state);
        const rRepeat = (positionCounts.get(rKey) || 0) >= 2;
        const e = rRepeat ? 0 : evaluate(state.board);
        unmakeMove(state);
        if (opponentMax ? e > pick : e < pick) pick = e;
      }
      val = pick;
    }
    unmakeMove(state);

    if (!selfRepeat) hasNonRepeat = true;
    results.push({ m, val, selfRepeat });
  }

  const candidates = hasNonRepeat ? results.filter((r) => !r.selfRepeat) : results;
  for (const { m, val } of candidates) {
    const better = maximizing ? val > bestVal : val < bestVal;
    if (better) {
      bestVal = val;
      bestMoves = [m];
    } else if (Math.abs(val - bestVal) <= 20) {
      bestMoves.push(m);
    }
  }
  if (bestMoves.length === 0) bestMoves = results.map((r) => r.m);

  return bestMoves[Math.floor(Math.random() * bestMoves.length)];
}

// ---------- online (WebRTC, 2-Code-Handshake) ----------

function filterSdp(sdp) {
  // Remove optional SDP attributes that are not needed for a data-channel-only
  // peer connection. This shrinks the payload (and therefore the QR code) without
  // affecting connectivity: header extensions, RTCP feedback, stream identifiers
  // and SSRC lines are all redundant for our use case.
  return String(sdp || "").split(/\r?\n/).filter(function (line) {
    if (/^a=extmap:/i.test(line)) return false;
    if (/^a=rtcp-fb:/i.test(line)) return false;
    if (/^a=msid:/i.test(line)) return false;
    if (/^a=ssrc:/i.test(line)) return false;
    if (/^a=msid-semantic:/i.test(line)) return false;
    return true;
  }).join("\r\n");
}

function serializeOffer(pc, role) {
  return LZString.compressToEncodedURIComponent(
    JSON.stringify({ v: 1, role, sdp: filterSdp(pc.localDescription.sdp) })
  );
}

function parsePayload(str) {
  const s = String(str || "").trim();
  if (!s) return null;
  const m = /#(o|a)=([A-Za-z0-9+/_=$-]+)/.exec(s);
  const raw = m ? m[2] : s;
  const role = m ? m[1] : null;
  try {
    const obj = JSON.parse(LZString.decompressFromEncodedURIComponent(raw));
    if (obj && obj.v === 1 && typeof obj.sdp === "string") {
      return { role: obj.role, sdp: obj.sdp, explicitRole: role };
    }
  } catch (e) {}
  return null;
}

function extractPayload(text) {
  const s = String(text || "").trim();
  if (!s) return null;
  return parsePayload(s);
}

function extractPublicIp(sdp) {
  const m = /a=candidate:[^\s]+\s+\d+\s+udp\s+\d+\s+([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)\s+\d+\s+typ\s+srflx/.exec(String(sdp || ""));
  return m ? m[1] : null;
}

function extractHostIds(sdp) {
  const ids = new Set();
  const re = /a=candidate:[^\s]+\s+1\s+udp\s+\d+\s+(\S+)\s+\d+\s+typ\s+host/g;
  let m;
  while ((m = re.exec(String(sdp || "")))) ids.add(m[1]);
  return ids;
}

// Zählt zwei Seiten als "dieselbe Maschine", wenn die lokalen Host-Kandidaten
// identisch sind (gleicher mDNS-.local-Name oder gleiche LAN-IP). Das ist
// verlässlicher als der Vergleich der öffentlichen IP, die auch zwei
// unterschiedliche Geräte hinter demselben Router teilt. Fällt nur auf die
// öffentliche IP zurück, wenn keine Host-Kandidaten vorhanden sind.
function isSameMachine(aSdp, bSdp) {
  const a = extractHostIds(aSdp);
  const b = extractHostIds(bSdp);
  if (a.size && b.size) {
    if (a.size !== b.size) return false;
    for (const v of a) if (!b.has(v)) return false;
    return true;
  }
  const ap = extractPublicIp(aSdp);
  const bp = extractPublicIp(bSdp);
  return !!(ap && bp && ap === bp);
}

function waitIceGathering(pc, timeoutMs) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === "complete") return resolve();
    const t = setTimeout(() => resolve(), timeoutMs || 3000);
    pc.addEventListener("icegatheringstatechange", () => {
      if (pc.iceGatheringState === "complete") {
        clearTimeout(t);
        resolve();
      }
    });
  });
}

function sendMsg(obj) {
  if (dataChannel && dataChannel.readyState === "open") {
    dataChannel.send(JSON.stringify(obj));
  }
}

function handleIncoming(event) {
  let msg;
  try {
    msg = JSON.parse(event.data);
  } catch (e) {
    return;
  }
  if (!msg || typeof msg.t !== "string") return;
  if (msg.t === "init") {
    applyInit(msg);
  } else if (msg.t === "ready") {
    onReady();
  } else if (msg.t === "move") {
    if (onlineOpen && msg.move && !gameOver) applyRemoteMove(msg.move);
  } else if (msg.t === "bye") {
    onPeerClosed();
  }
}

function applyInit(msg) {
  if (msg.state && Array.isArray(msg.state.board) && msg.state.board.length === 64) {
    state = {
      board: msg.state.board.slice(),
      turn: msg.state.turn || "w",
      castling: msg.state.castling || { wK: true, wQ: true, bK: true, bQ: true },
      ep: msg.state.ep || null,
      halfmove: msg.state.halfmove || 0,
      fullmove: msg.state.fullmove || 1,
      hole: msg.state.hole == null ? START_HOLE : msg.state.hole,
      history: [],
    };
  }
  if (!onlineReady) {
    onlineReady = true;
    startOnlineGame();
    sendMsg({ t: "ready" });
  }
}

function onReady() {
  if (!onlineReady) {
    onlineReady = true;
    startOnlineGame();
  }
}

function startOnlineGame() {
  mode = "online";
  gameToken++;
  selected = null;
  legalTargets = [];
  lastMove = null;
  pendingPromotion = null;
  pendingSlidePromotion = null;
  gameOver = false;
  resultVisible = false;
  statusText = "";
  moveLog = [];
  undoStack = [];
  computerThinking = false;
  hoveredArrow = null;
  positionCounts = new Map();
  recordPosition();
  refreshLegal();
  overlay.classList.remove("visible");
  try {
    history.replaceState(null, "", location.pathname + location.search);
  } catch (e) {
    // file:// erlaubt das nicht; ignorieren
  }
  render();
}

function openPeer(role) {
  closeOnline();
  onlineRole = role;
  myColor = role === "host" ? "w" : "b";
  onlineOpen = false;
  onlineReady = false;
  peer = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.l.google.com:19302" }] });
  peer.addEventListener("connectionstatechange", () => {
    if (["disconnected", "failed", "closed"].includes(peer.connectionState) && onlineOpen) {
      onPeerClosed();
    }
  });
  if (role === "host") {
    dataChannel = peer.createDataChannel("game");
    attachDataChannel(dataChannel);
  } else {
    peer.ondatachannel = (ev) => {
      dataChannel = ev.channel;
      attachDataChannel(dataChannel);
    };
  }
  return peer;
}

function attachDataChannel(dc) {
  dc.onopen = () => {
    onlineOpen = true;
    clearConnectWatchdog();
    if (onlineRole === "host") sendMsg({ t: "init", role: "host", state: cloneState(state) });
  };
  dc.onclose = () => {
    if (onlineOpen) onPeerClosed();
  };
  dc.onmessage = handleIncoming;
}

function closeOnline() {
  stopQrScanner();
  clearConnectWatchdog();
  if (dataChannel) {
    try {
      dataChannel.onopen = null;
      dataChannel.onclose = null;
      dataChannel.onmessage = null;
      dataChannel.close();
    } catch (e) {}
    dataChannel = null;
  }
  if (peer) {
    try {
      peer.close();
    } catch (e) {}
    peer = null;
  }
  onlineOpen = false;
  onlineReady = false;
  onlineRole = null;
  myColor = null;
  onlinePending = null;
  onlineSameIp = false;
  myPublicIp = null;
}

function onPeerClosed() {
  if (onlineOpen) {
    onlineOpen = false;
    gameOver = true;
    statusText = "Verbindung getrennt.";
    resultVisible = true;
    overlayContent.innerHTML =
      "<h1>Verbindung getrennt</h1>" +
      "<p>Der Gegner hat die Verbindung verlassen.</p>" +
      '<div class="buttons"><button data-action="menu" class="secondary">Men\u00fc</button></div>';
  } else if (onlineConnectWaiting) {
    onConnectFailure("Der Gegner ist nicht verbunden.");
  }
  overlay.classList.add("visible");
  render();
}

function clearConnectWatchdog() {
  if (onlineConnectWatchdog) {
    clearTimeout(onlineConnectWatchdog);
    onlineConnectWatchdog = null;
  }
  onlineConnectWaiting = false;
}

function onConnectFailure(message) {
  clearConnectWatchdog();
  if (onlineRole === "guest") {
    overlayContent.innerHTML =
      "<h1>Keine Verbindung</h1>" +
      "<p>" + (message || "Der Host hat den Code noch nicht \u00fcbernommen oder die Verbindung ist fehlgeschlagen.") + "</p>" +
      "<p class=\"hint\">Bitte beide Fenster schlie\u00dfen und von Neuem starten.</p>" +
      '<div class="buttons"><button data-action="online-join-back" type="button">Zur\u00fcck</button></div>';
    overlay.classList.add("visible");
    return;
  }
  const sameMachineHint = onlineSameIp
    ? "<p><strong>Host und Gast sehen dieselbe \u00f6ffentliche IP</strong> \u2013 wahrscheinlich derselbe Rechner oder Router.</p>"
    : "";
  overlayContent.innerHTML =
    "<h1>Keine Verbindung</h1>" +
    "<p>" + (message || "Die Peer-to-Peer-Verbindung konnte nicht aufgebaut werden.") + "</p>" +
    sameMachineHint +
    "<p class=\"hint\"><strong>Zwei Fenster im selben Browser</strong> (oder zwei Rechner hinter demselben Router ohne NAT-Loopback) k\u00f6nnen sich per WebRTC nicht verbinden. Nutze bitte <strong>zwei echte Ger\u00e4te</strong> (z.&nbsp;B. Laptop + Handy) im selben WLAN \u2013 das funktioniert \u00fcber die lokale WLAN-Adresse.</p>" +
    "<p class=\"hint\">Au\u00dferdem: Firewall kann ausgehende UDP blockieren. STUN (stun.l.google.com) muss erreichbar sein.</p>" +
    '<div class="buttons"><button data-action="online-fail" type="button">Neu versuchen</button></div>';
  overlay.classList.add("visible");
}

let lastQrText = null;

function drawQr(text, size, canvasId) {
  if (text != null) lastQrText = text;
  size = size || 320;
  const qr = QR.create(text != null ? text : lastQrText, { errorCorrectionLevel: "L", margin: 2 });
  const n = qr.modules.size;
  const out = document.getElementById(canvasId || "qr");
  if (!out) return;
  out.width = size;
  out.height = size;
  const octx = out.getContext("2d");
  octx.fillStyle = "#ffffff";
  octx.fillRect(0, 0, size, size);
  const s = size / n;
  octx.fillStyle = "#111111";
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (qr.modules.get(x, y)) octx.fillRect(Math.floor(x * s), Math.floor(y * s), Math.ceil(s), Math.ceil(s));
    }
  }
}

function showQrFullscreen() {
  if (!lastQrText) return;
  let box = document.getElementById("qr-fullscreen");
  if (box) box.remove();
  const tmp = document.createElement("div");
  tmp.innerHTML =
    '<div id="qr-fullscreen" style="position:fixed;inset:0;background:#000;display:flex;align-items:center;justify-content:center;z-index:9999;cursor:pointer;">' +
    '<canvas id="qr-fs" style="max-width:95vw;max-height:95vh;width:auto;height:auto;background:#fff;border-radius:8px;"></canvas>' +
    '</div>';
  box = tmp.firstChild;
  document.body.appendChild(box);
  const fsSize = Math.min(window.innerWidth, window.innerHeight) * 0.95;
  drawQr(lastQrText, Math.floor(fsSize), "qr-fs");
  box.addEventListener("click", function () { box.remove(); });
}

function insertScanBox() {
  let box = document.getElementById("qr-scan-box");
  if (box) return box;
  const tmp = document.createElement("div");
  tmp.innerHTML =
    '<div class="qr-scan-box" id="qr-scan-box">' +
    '<video id="qr-video" playsinline muted autoplay></video>' +
    '<p class="scan-status">Kamera wird gestartet&hellip;</p>' +
    "</div>";
  box = tmp.firstChild;
  const codeBox = overlayContent.querySelector(".code-box textarea")
    ? overlayContent.querySelector(".code-box textarea").closest(".code-box")
    : overlayContent.querySelector(".code-box");
  if (codeBox) codeBox.insertBefore(box, codeBox.firstChild);
  else overlayContent.appendChild(box);
  return box;
}

function setScanStatus(text) {
  const s = document.querySelector("#qr-scan-box .scan-status");
  if (s) s.textContent = text;
}

function stopQrScanner() {
  scannerActive = false;
  if (scannerTimer) {
    cancelAnimationFrame(scannerTimer);
    scannerTimer = null;
  }
  if (scannerStream) {
    scannerStream.getTracks().forEach(function (t) { t.stop(); });
    scannerStream = null;
  }
  const box = document.getElementById("qr-scan-box");
  if (box) box.remove();
  document.querySelectorAll("#overlay .qr-wrap").forEach(function (el) { el.style.display = ""; });
}

function resetScanButton() {
  const b = document.querySelector('button[data-action="online-scan"]');
  if (b) {
    b.textContent = "QR scannen";
    b.disabled = false;
  }
}

function showScanError(msg) {
  stopQrScanner();
  const box = insertScanBox();
  const video = box.querySelector("video");
  if (video) video.style.display = "none";
  setScanStatus(msg);
  resetScanButton();
}

function startQrScanner(onCode) {
  stopQrScanner();
  const box = insertScanBox();
  document.querySelectorAll("#overlay .qr-wrap").forEach(function (el) { el.style.display = "none"; });
  const video = box.querySelector("video");
  const setStatus = function (t) { setScanStatus(t); };
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    video.style.display = "none";
    setStatus("Kamera in diesem Browser nicht verfügbar – Code manuell eingeben.");
    resetScanButton();
    return;
  }
  scannerActive = true;
  setStatus("Kamera wird gestartet&hellip;");
  navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false })
    .then(function (stream) {
      if (!scannerActive) {
        stream.getTracks().forEach(function (t) { t.stop(); });
        return null;
      }
      scannerStream = stream;
      video.srcObject = stream;
      return video.play();
    })
    .then(function () {
      if (!scannerActive || !scannerStream) return;
      setStatus("QR-Code ausrichten &hellip;");
      const c = document.createElement("canvas");
      const cctx = c.getContext("2d", { willReadFrequently: true });
      let frame = 0;
      const tick = function () {
        if (!scannerActive) return;
        frame++;
        if (video.readyState >= 2 && video.videoWidth > 0 && (frame & 1) === 0) {
          const w = video.videoWidth;
          const h = video.videoHeight;
          if (c.width !== w) c.width = w;
          if (c.height !== h) c.height = h;
          cctx.drawImage(video, 0, 0, w, h);
          const img = cctx.getImageData(0, 0, w, h);
          const result = jsQR(img.data, w, h, { inversionAttempts: "dontInvert" });
          if (result && result.data && result.data.trim()) {
            stopQrScanner();
            onCode(result.data.trim());
            return;
          }
        }
        scannerTimer = requestAnimationFrame(tick);
      };
      scannerTimer = requestAnimationFrame(tick);
    })
    .catch(function (err) {
      let msg = "Kamera konnte nicht gestartet werden – Code manuell eingeben.";
      if (err && err.name === "NotAllowedError") msg = "Kamerazugriff verweigert – im Browser erlauben oder Code manuell eingeben.";
      else if (err && (err.name === "NotFoundError" || err.name === "OverconstrainedError")) msg = "Keine passende Kamera gefunden – Code manuell eingeben.";
      stopQrScanner();
      const box2 = insertScanBox();
      box2.querySelector("video").style.display = "none";
      setStatus(msg);
      resetScanButton();
    });
}

function toggleQrScanner() {
  if (scannerActive) {
    stopQrScanner();
    resetScanButton();
    return;
  }
  const onCode = function (code) {
    const parsed = parsePayload(code);
    if (!parsed) {
      showScanError("Code nicht lesbar – bitte erneut scannen oder unten manuell eintragen.");
      return;
    }
    if (onlineRole === "host") {
      if (parsed.role === "host") {
        showScanError("Das ist ein Verbindungscode, kein Antwort-Code.");
        return;
      }
      doOnlineAcceptAnswer(code).catch(function () {});
    } else if (onlineRole === "guest") {
      if (parsed.role === "guest") {
        showScanError("Das ist ein Antwort-Code, kein Verbindungscode.");
        return;
      }
      doOnlineJoinWithPayload(code);
    }
  };
  startQrScanner(onCode);
}

function copyText(text, done) {
  const finish = (ok) => { if (done) done(ok); };
  const fallback = () => {
    let ok = false;
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-1000px";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ok = document.execCommand("copy");
      document.body.removeChild(ta);
    } catch (e) { ok = false; }
    finish(ok);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => finish(true), fallback);
  } else {
    fallback();
  }
}

function showOnlineStart() {
  onlineRole = "host";
  myColor = "w";
  onlinePending = null;
  openPeer("host");
  state = createState();
  refreshLegal();
  overlayContent.innerHTML =
    "<h1>2 Spieler online</h1>" +
    "<p class=\"hint\">Du spielst Wei\u00df.</p>" +
    '<div class="section-label">1. Dein Code \u2013 vom Gegner einscannen lassen</div>' +
    '<div class="qr-wrap"><canvas id="qr" width="320" height="320"></canvas></div>' +
    '<div class="code-box">' +
    '<input id="online-url" type="hidden" />' +
    '<div class="buttons"><button data-action="online-copy" type="button">Code kopieren</button></div>' +
    "</div>" +
    '<div class="section-label">2. Antwort des Gegners \u2013 scannen oder eintragen</div>' +
    '<div class="code-box">' +
    '<textarea id="online-code" rows="4" placeholder="Antwort-Code des Gegners eintragen oder QR scannen"></textarea>' +
    '<div class="buttons">' +
    '<button data-action="online-accept">Verbinden</button>' +
    '<button data-action="online-scan" type="button">QR scannen</button>' +
    '<button data-action="online-cancel" class="secondary">Abbrechen</button>' +
    "</div></div>";
  overlay.classList.add("visible");

  (async () => {
    try {
      await peer.setLocalDescription(await peer.createOffer());
      await waitIceGathering(peer, 3000);
      const payload = serializeOffer(peer, "host");
      const url = location.origin + location.pathname + "#o=" + payload;
      shareCode = url;
      document.getElementById("online-url").value = url;
      drawQr(url);
    } catch (err) {
      overlayContent.innerHTML =
        "<h1>Fehler</h1><p>Verbindung konnte nicht aufgebaut werden: " + (err && err.message ? err.message : "unbekannter Fehler") + "</p>" +
        '<div class="buttons"><button data-action="menu" class="secondary">Men\u00fc</button></div>';
      overlay.classList.add("visible");
    }
  })();
}

function showOnlineJoin(prefillPayload) {
  onlineRole = "guest";
  myColor = "b";
  onlinePending = null;
  openPeer("guest");
  state = createState();
  refreshLegal();
  const pre = prefillPayload ? prefillPayload : "";
  overlayContent.innerHTML =
    "<h1>2 Spieler online</h1>" +
    "<p class=\"hint\">Trage den Verbindungscode des Hosts ein (oder scanne seinen QR-Code). Du spielst Schwarz.</p>" +
    '<div class="code-box"><textarea id="online-code" rows="4" placeholder="o=... oder kompletter Link">#' + (pre ? "o=" + pre : "") + "</textarea>" +
    '<div class="buttons">' +
    '<button data-action="online-join">Code \u00fcbernehmen</button>' +
    '<button data-action="online-scan" type="button">QR scannen</button>' +
    '<button data-action="online-cancel" class="secondary">Abbrechen</button>' +
    "</div></div>";
  overlay.classList.add("visible");
  if (prefillPayload) doOnlineJoinWithPayload(prefillPayload);
}

function doOnlineJoinWithPayload(payload) {
  return new Promise((resolve, reject) => {
    (async () => {
      try {
        const parsed = parsePayload(payload);
        if (!parsed) throw new Error("Code nicht lesbar");
        if (parsed.role === "guest") throw new Error("Das ist ein Antwort-Code, kein Verbindungscode");
        await peer.setRemoteDescription({ type: "offer", sdp: parsed.sdp });
        await peer.setLocalDescription(await peer.createAnswer());
        await waitIceGathering(peer, 3000);
        const answerPayload = serializeOffer(peer, "guest");
        const url = location.origin + location.pathname + "#a=" + answerPayload;
        shareCode = url;
        overlayContent.innerHTML =
          "<h1>2 Spieler online</h1>" +
          "<p class=\"hint\">Dein Antwort-Code: Code kopieren oder QR-Code zeigen. Der Host tr\u00e4gt ihn ein. Halte dieses Fenster offen, dann startet das Spiel automatisch.</p>" +
          '<div class="qr-wrap"><canvas id="qr" width="320" height="320"></canvas></div>' +
          '<div class="code-box"><textarea id="online-code" readonly rows="3">' + url + "</textarea>" +
          '<div class="buttons">' +
          '<button data-action="online-copy" type="button">Code kopieren</button>' +
          '<button data-action="online-cancel" class="secondary">Abbrechen</button>' +
          "</div></div>";
        overlay.classList.add("visible");
        drawQr(url);
        onlineConnectWaiting = true;
        onlineConnectWatchdog = setTimeout(function () {
          if (!onlineOpen) onConnectFailure("Der Host hat den Code noch nicht \u00fcbernommen. Bitte erneut versuchen.");
        }, 60000);
        resolve(true);
      } catch (err) {
        overlayContent.innerHTML =
          "<h1>Fehler</h1><p>" + (err && err.message ? err.message : "unbekannter Fehler") + "</p>" +
          '<div class="buttons"><button data-action="online-join-back" class="secondary">Zur\u00fcck</button></div>';
        overlay.classList.add("visible");
        reject(err);
      }
    })();
  });
}

function doOnlineAcceptAnswer(answerText) {
  return new Promise((resolve, reject) => {
    (async () => {
      try {
        const parsed = parsePayload(answerText);
        if (!parsed) throw new Error("Code nicht lesbar");
        if (parsed.role === "host") throw new Error("Das ist ein Verbindungscode, kein Antwort-Code");
        onlineSameIp = isSameMachine(peer.localDescription && peer.localDescription.sdp, parsed.sdp);
        await peer.setRemoteDescription({ type: "answer", sdp: parsed.sdp });
        const btn = document.querySelector('button[data-action="online-accept"]');
        if (btn) btn.disabled = true;
        overlayContent.innerHTML =
          "<h1>Verbinde&hellip;</h1>" +
          "<p class=\"hint\">Sobald die Verbindung steht, startet das Spiel. Halte dieses Fenster offen.</p>";
        overlay.classList.add("visible");
        onlineConnectWaiting = true;
        onlineConnectWatchdog = setTimeout(function () {
          if (!onlineOpen) onConnectFailure();
        }, 15000);
        resolve(true);
      } catch (err) {
        overlayContent.innerHTML =
          "<h1>Fehler</h1><p>" + (err && err.message ? err.message : "unbekannter Fehler") + "</p>" +
          '<div class="buttons"><button data-action="online-cancel" class="secondary">Abbrechen</button></div>';
        overlay.classList.add("visible");
        reject(err);
      }
    })();
  });
}

function handleOnlineAction(action) {
  if (action === "online") {
    const hash = location.hash;
    const m = /#(o|a)=([A-Za-z0-9+/_=$-]+)/.exec(hash);
    if (m && m[1] === "o") {
      showOnlineJoin(m[2]);
    } else if (m) {
      closeOnline();
      showOnlineJoin();
    } else {
      showOnlineStart();
    }
    return true;
  }
  if (action === "online-cancel") {
    closeOnline();
    showMenu();
    return true;
  }
  if (action === "online-join") {
    const ta = document.getElementById("online-code");
    const text = ta ? ta.value.trim() : "";
    doOnlineJoinWithPayload(text);
    return true;
  }
  if (action === "online-join-back") {
    showOnlineJoin();
    return true;
  }
  if (action === "online-fail") {
    closeOnline();
    showOnlineStart();
    return true;
  }
  if (action === "online-scan") {
    toggleQrScanner();
    return true;
  }
  if (action === "online-accept") {
    const ta = document.getElementById("online-code");
    const text = ta ? ta.value.trim() : "";
    doOnlineAcceptAnswer(text).catch(function () { /* Fehler wird über UI angezeigt */ });
    return true;
  }
  if (action === "online-copy") {
    copyText(shareCode, (ok) => {
      const b = document.querySelector('button[data-action="online-copy"]');
      if (b) {
        b.textContent = ok ? "Kopiert!" : "Fehler – manuell kopieren";
        b.disabled = true;
        setTimeout(() => { b.textContent = "Code kopieren"; b.disabled = false; }, 1800);
      }
    });
    return true;
  }
  return false;
}

// ---------- rendering ----------

function roundRect(x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawPiece(piece, cx, cy, size) {
  const color = piece[0];
  const glyph = GLYPH[piece[1]];
  ctx.font = Math.round(size * 0.8) + 'px "Segoe UI Symbol", "Noto Sans Symbols 2", "DejaVu Sans", serif';
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.lineWidth = Math.max(2, size * 0.035);
  ctx.strokeStyle = "#2b2b2b";
  ctx.fillStyle = color === "w" ? "#f7f7f7" : "#555555";
  ctx.strokeText(glyph, cx, cy + size * 0.04);
  ctx.fillText(glyph, cx, cy + size * 0.04);
}

function drawHole() {
  const o = tileOrigin(state.hole);
  ctx.fillStyle = LIGHT_SQ;
  ctx.fillRect(BOARD_X + o.c * SQ, BOARD_Y + o.r * SQ, 2 * SQ, 2 * SQ);
}

function wobbleLine(x1, y1, x2, y2, amp = 3, segs = 12) {
  const dx = (x2 - x1) / segs;
  const dy = (y2 - y1) / segs;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  for (let i = 1; i < segs; i++) {
    const x = x1 + dx * i + (Math.random() - 0.5) * amp * 2;
    const y = y1 + dy * i + (Math.random() - 0.5) * amp * 2;
    ctx.lineTo(x, y);
  }
  ctx.lineTo(x2, y2);
}

function drawTileGrid() {
  ctx.save();
  ctx.strokeStyle = "rgba(0, 0, 0, 0.55)";
  ctx.lineWidth = 2.5;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (let k = 1; k < 4; k++) {
    const x = BOARD_X + k * 2 * SQ;
    wobbleLine(x, BOARD_Y, x, BOARD_Y + BOARD);
    ctx.stroke();
    const y = BOARD_Y + k * 2 * SQ;
    wobbleLine(BOARD_X, y, BOARD_X + BOARD, y);
    ctx.stroke();
  }
  ctx.restore();
}

function drawTileNumbers() {
  ctx.save();
  ctx.font = "bold 11px system-ui";
  ctx.textAlign = "right";
  ctx.textBaseline = "top";
  for (let t = 0; t < 16; t++) {
    const o = tileOrigin(t);
    const x = BOARD_X + (o.c + 2) * SQ - 6;
    const y = BOARD_Y + o.r * SQ + 5;
    ctx.fillStyle = t === state.hole ? "rgba(0, 0, 0, 0.22)" : "rgba(255, 255, 255, 0.32)";
    ctx.fillText(String(t + 1), x, y);
  }
  ctx.restore();
}

function slideArrowDefs() {
  const tr = Math.floor(state.hole / 4);
  const tc = state.hole % 4;
  const cx = BOARD_X + (2 * tc + 1) * SQ;
  const cy = BOARD_Y + (2 * tr + 1) * SQ;
  const defs = [];
  if (tr > 0) defs.push({ tile: (tr - 1) * 4 + tc, x: cx, y: BOARD_Y + 2 * tr * SQ, dir: "down" });
  if (tr < 3) defs.push({ tile: (tr + 1) * 4 + tc, x: cx, y: BOARD_Y + (2 * tr + 2) * SQ, dir: "up" });
  if (tc > 0) defs.push({ tile: tr * 4 + (tc - 1), x: BOARD_X + 2 * tc * SQ, y: cy, dir: "right" });
  if (tc < 3) defs.push({ tile: tr * 4 + (tc + 1), x: BOARD_X + (2 * tc + 2) * SQ, y: cy, dir: "left" });
  return defs;
}

function drawArrowButton(a, active) {
  const r = active ? ARROW_R + 1 : ARROW_R;
  ctx.save();
  ctx.beginPath();
  ctx.arc(a.x, a.y, r, 0, Math.PI * 2);
  ctx.fillStyle = active ? "rgba(28, 35, 43, 0.62)" : "rgba(28, 35, 43, 0.4)";
  ctx.fill();
  ctx.strokeStyle = active ? "rgba(255, 255, 255, 0.55)" : "rgba(255, 255, 255, 0.24)";
  ctx.lineWidth = 1;
  ctx.stroke();

  const s = active ? 6.5 : 6;
  ctx.fillStyle = active ? "rgba(255, 255, 255, 0.98)" : "rgba(255, 255, 255, 0.82)";
  ctx.beginPath();
  if (a.dir === "down") {
    ctx.moveTo(a.x, a.y + s);
    ctx.lineTo(a.x - s * 0.9, a.y - s * 0.6);
    ctx.lineTo(a.x + s * 0.9, a.y - s * 0.6);
  } else if (a.dir === "up") {
    ctx.moveTo(a.x, a.y - s);
    ctx.lineTo(a.x - s * 0.9, a.y + s * 0.6);
    ctx.lineTo(a.x + s * 0.9, a.y + s * 0.6);
  } else if (a.dir === "right") {
    ctx.moveTo(a.x + s, a.y);
    ctx.lineTo(a.x - s * 0.6, a.y - s * 0.9);
    ctx.lineTo(a.x - s * 0.6, a.y + s * 0.9);
  } else {
    ctx.moveTo(a.x - s, a.y);
    ctx.lineTo(a.x + s * 0.6, a.y - s * 0.9);
    ctx.lineTo(a.x + s * 0.6, a.y + s * 0.9);
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawSlideArrows() {
  const tiles = new Set(legalActions.filter((m) => m.kind === "slide").map((m) => m.fromTile));
  for (const d of slideArrowDefs()) {
    if (tiles.has(d.tile)) drawArrowButton(d, hoveredArrow === d.tile);
  }
}

function hitSlideArrow(p) {
  for (const d of slideArrowDefs()) {
    const dx = p.x - d.x;
    const dy = p.y - d.y;
    if (dx * dx + dy * dy <= (ARROW_R + 4) ** 2) {
      const slide = legalActions.find((m) => m.kind === "slide" && m.fromTile === d.tile);
      if (slide) return slide;
    }
  }
  return null;
}

function render() {
  ctx.clearRect(0, 0, WIDTH, HEIGHT);
  ctx.fillStyle = "#0d1117";
  ctx.fillRect(0, 0, WIDTH, HEIGHT);

  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      ctx.fillStyle = (r + c) % 2 === 0 ? LIGHT_SQ : DARK_SQ;
      ctx.fillRect(BOARD_X + c * SQ, BOARD_Y + r * SQ, SQ, SQ);
    }
  }

  drawHole();
  drawTileGrid();
  drawTileNumbers();

  if (lastMove) {
    ctx.fillStyle = "rgba(255, 214, 0, 0.35)";
    const cells = lastMove.kind === "slide" ? tileSquares(lastMove.toTile) : [lastMove.from, lastMove.to];
    for (const idx of cells) {
      ctx.fillRect(BOARD_X + colOf(idx) * SQ, BOARD_Y + rowOf(idx) * SQ, SQ, SQ);
    }
  }

  if (selected !== null) {
    ctx.fillStyle = "rgba(88, 166, 255, 0.45)";
    ctx.fillRect(BOARD_X + colOf(selected) * SQ, BOARD_Y + rowOf(selected) * SQ, SQ, SQ);
  }

  const kingIdx = findKing(state.board, state.turn);
  if (kingIdx >= 0 && isSquareAttacked(state, kingIdx, other(state.turn))) {
    ctx.fillStyle = "rgba(255, 60, 60, 0.55)";
    ctx.fillRect(BOARD_X + colOf(kingIdx) * SQ, BOARD_Y + rowOf(kingIdx) * SQ, SQ, SQ);
  }

  for (const m of legalTargets) {
    const cx = BOARD_X + colOf(m.to) * SQ + SQ / 2;
    const cy = BOARD_Y + rowOf(m.to) * SQ + SQ / 2;
    if (state.board[m.to] || m.enPassant) {
      ctx.beginPath();
      ctx.arc(cx, cy, SQ * 0.42, 0, Math.PI * 2);
      ctx.lineWidth = 6;
      ctx.strokeStyle = "rgba(20, 20, 20, 0.35)";
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.arc(cx, cy, SQ * 0.14, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(20, 20, 20, 0.35)";
      ctx.fill();
    }
  }

  for (let i = 0; i < 64; i++) {
    const p = state.board[i];
    if (!p || isHoleSquare(state, i)) continue;
    drawPiece(p, BOARD_X + colOf(i) * SQ + SQ / 2, BOARD_Y + rowOf(i) * SQ + SQ / 2, SQ);
  }

  ctx.font = "12px system-ui";
  ctx.fillStyle = "rgba(0, 0, 0, 0.45)";
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  for (let c = 0; c < 8; c++) {
    ctx.fillText("abcdefgh"[c], BOARD_X + c * SQ + 4, BOARD_Y + BOARD - 16);
  }
  for (let r = 0; r < 8; r++) {
    ctx.fillText(String(8 - r), BOARD_X + 4, BOARD_Y + r * SQ + 4);
  }

  if (humanCanAct()) drawSlideArrows();

  ctx.strokeStyle = "#2b2b2b";
  ctx.lineWidth = 2.5;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const bx = BOARD_X - 1, by = BOARD_Y - 1, bw = BOARD + 2, bh = BOARD + 2;
  wobbleLine(bx, by, bx + bw, by); ctx.stroke();
  wobbleLine(bx + bw, by, bx + bw, by + bh); ctx.stroke();
  wobbleLine(bx + bw, by + bh, bx, by + bh); ctx.stroke();
  wobbleLine(bx, by + bh, bx, by); ctx.stroke();

  drawPanel();

  if (pendingPromotion) {
    drawPromotionChooser(state.turn, "Umwandlung w\u00e4hlen");
  } else if (pendingSlidePromotion) {
    const n = pendingSlidePromotion.queue.length;
    drawPromotionChooser(state.turn, "Umwandlung " + (pendingSlidePromotion.current + 1) + "/" + n);
  }
}

function drawPanel() {
  ctx.fillStyle = "#1c232b";
  roundRect(PANEL_X, PANEL_Y, PANEL_W, PANEL_H, 14);
  ctx.fill();
  ctx.strokeStyle = "#30363d";
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";

  ctx.fillStyle = "#e6edf3";
  ctx.font = "bold 24px system-ui";
  ctx.fillText("Schach", PANEL_X + 18, PANEL_Y + 38);

  ctx.fillStyle = "#8b949e";
  ctx.font = "13px system-ui";
  const modeLabel = mode === "online" ? (myColor === "w" ? "2 Spieler online (Wei\u00df)" : "2 Spieler online (Schwarz)") : (mode === "computer" ? "Gegen Computer" : "2 Spieler");
  ctx.fillText(modeLabel, PANEL_X + 18, PANEL_Y + 60);

  ctx.fillStyle = "#8b949e";
  ctx.font = "12px system-ui";
  ctx.fillText("2\u00d72-Pl\u00e4ttchen \u00b7 Loch", PANEL_X + 18, PANEL_Y + 78);

  const turnColor = state.turn;
  if (computerThinking) {
    ctx.fillStyle = "#f2cc60";
    ctx.font = "bold 15px system-ui";
    ctx.fillText("Computer denkt \u2026", PANEL_X + 18, PANEL_Y + 102);
  } else if (mode === "online") {
    const label = state.turn === myColor ? "Dein Zug" : "Gegner am Zug";
    ctx.fillStyle = "#e6edf3";
    ctx.font = "bold 15px system-ui";
    ctx.fillText(label, PANEL_X + 18, PANEL_Y + 102);
  } else {
    let label;
    if (mode === "computer") label = turnColor === "w" ? "Du bist am Zug" : "Computer am Zug";
    else label = turnColor === "w" ? "Wei\u00df am Zug" : "Schwarz am Zug";
    ctx.fillStyle = "#e6edf3";
    ctx.font = "bold 15px system-ui";
    ctx.fillText(label, PANEL_X + 18, PANEL_Y + 102);
  }

  ctx.beginPath();
  ctx.arc(PANEL_X + PANEL_W - 26, PANEL_Y + 30, 7, 0, Math.PI * 2);
  ctx.fillStyle = turnColor === "w" ? "#f7f7f7" : "#1a1a1a";
  ctx.strokeStyle = "#8b949e";
  ctx.lineWidth = 1.5;
  ctx.fill();
  ctx.stroke();

  if (statusText) {
    ctx.fillStyle = "#f2cc60";
    ctx.font = "bold 14px system-ui";
    ctx.fillText(statusText, PANEL_X + 18, PANEL_Y + 126);
  }

  ctx.strokeStyle = "#30363d";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(PANEL_X + 18, PANEL_Y + 146);
  ctx.lineTo(PANEL_X + PANEL_W - 18, PANEL_Y + 146);
  ctx.stroke();

  ctx.font = "13px ui-monospace, monospace";
  ctx.fillStyle = "#adbac7";
  const visible = moveLog.slice(-13);
  const startIndex = moveLog.length - visible.length;
  for (let k = 0; k < visible.length; k++) {
    const abs = startIndex + k;
    const text = abs % 2 === 0 ? abs / 2 + 1 + ". " + visible[k] : "   " + visible[k];
    ctx.fillText(text, PANEL_X + 18, PANEL_Y + 168 + k * 18);
  }

  buttons = [
    { x: PANEL_X + 16, y: PANEL_Y + 420, w: PANEL_W - 32, h: 42, label: "Neues Spiel", action: "restart" },
    { x: PANEL_X + 16, y: PANEL_Y + 472, w: PANEL_W - 32, h: 42, label: "Men\u00fc", action: "menu" },
  ];
  if (mode !== "online") {
    buttons.push({ x: PANEL_X + 16, y: PANEL_Y + 522, w: PANEL_W - 32, h: 32, label: "\u2190 Zur\u00fcck", action: "undo", subtle: true });
  }
  for (const b of buttons) {
    roundRect(b.x, b.y, b.w, b.h, b.subtle ? 8 : 10);
    if (b.subtle) {
      ctx.fillStyle = "#21262d";
      ctx.fill();
      ctx.strokeStyle = "#30363d";
      ctx.lineWidth = 1;
      ctx.stroke();
    } else {
      ctx.fillStyle = b.action === "menu" ? "#30363d" : "#1f6feb";
      ctx.fill();
    }
    ctx.fillStyle = b.subtle ? (undoStack.length ? "#adbac7" : "#484f58") : "#e6edf3";
    ctx.font = b.subtle ? "13px system-ui" : "bold 14px system-ui";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(b.label, b.x + b.w / 2, b.y + b.h / 2 + 1);
  }

  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
}

function promotionLayout() {
  const w = 64;
  const gap = 10;
  const total = w * 4 + gap * 3;
  const x0 = BOARD_X + (BOARD - total) / 2;
  const y0 = BOARD_Y + BOARD / 2 - w / 2 + 10;
  return ["Q", "R", "B", "N"].map((t, k) => ({ type: t, x: x0 + k * (w + gap), y: y0, w, h: w }));
}

function drawPromotionChooser(color, title) {
  ctx.fillStyle = "rgba(13, 17, 23, 0.6)";
  ctx.fillRect(BOARD_X, BOARD_Y, BOARD, BOARD);

  const cells = promotionLayout();
  const pad = 16;
  const px = cells[0].x - pad;
  const py = cells[0].y - 34;
  const pw = cells[3].x + cells[3].w + pad - px;
  const ph = cells[0].h + 34 + pad;

  ctx.fillStyle = "#1c232b";
  roundRect(px, py, pw, ph, 12);
  ctx.fill();
  ctx.strokeStyle = "#30363d";
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = "#e6edf3";
  ctx.font = "bold 15px system-ui";
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  ctx.fillText(title, px + pw / 2, py + 24);

  for (const cell of cells) {
    ctx.fillStyle = LIGHT_SQ;
    ctx.fillRect(cell.x, cell.y, cell.w, cell.h);
    ctx.strokeStyle = "#30363d";
    ctx.strokeRect(cell.x, cell.y, cell.w, cell.h);
    drawPiece(color + cell.type, cell.x + cell.w / 2, cell.y + cell.h / 2, cell.w);
  }

  ctx.textAlign = "left";
}

function pointerPosition(event) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: ((event.clientX - rect.left) / rect.width) * WIDTH,
    y: ((event.clientY - rect.top) / rect.height) * HEIGHT,
  };
}

function insideRect(p, r) {
  return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
}

function handleButton(action) {
  if (action === "restart") {
    if (mode === "online" && onlineRole === "guest") {
      showMenu();
      return;
    }
    if (mode === "online") {
      state = createState();
      refreshLegal();
      startOnlineGame();
      sendMsg({ t: "init", role: "host", state: cloneState(state) });
      return;
    }
    startGame(mode);
  } else if (action === "menu") {
    if (mode === "online") closeOnline();
    showMenu();
  } else if (action === "undo") undoMove();
}

function handleBoardClick(p) {
  const c = Math.floor((p.x - BOARD_X) / SQ);
  const r = Math.floor((p.y - BOARD_Y) / SQ);
  if (!inside(r, c)) {
    selected = null;
    legalTargets = [];
    render();
    return;
  }
  const idx = r * 8 + c;

  if (selected !== null) {
    const matches = legalTargets.filter((m) => m.to === idx);
    if (matches.length) {
      if (matches[0].promotion) {
        pendingPromotion = matches;
        render();
        return;
      }
      applyMove(matches[0]);
      return;
    }
  }

  const piece = state.board[idx];
  if (piece && piece[0] === state.turn && !isHoleSquare(state, idx)) {
    selected = idx;
    legalTargets = legalActions.filter((m) => m.kind === "move" && m.from === idx);
  } else {
    selected = null;
    legalTargets = [];
  }
  render();
}

canvas.addEventListener("pointerdown", (event) => {
  if (overlay.classList.contains("visible")) return;
  const p = pointerPosition(event);

  if (pendingPromotion) {
    for (const cell of promotionLayout()) {
      if (insideRect(p, cell)) {
        const move = pendingPromotion.find((m) => m.promotion === cell.type);
        if (move) applyMove(move);
        return;
      }
    }
    return;
  }

  if (pendingSlidePromotion) {
    for (const cell of promotionLayout()) {
      if (insideRect(p, cell)) {
        applySlidePromotion(cell.type);
        return;
      }
    }
    return;
  }

  for (const b of buttons) {
    if (insideRect(p, b)) {
      handleButton(b.action);
      return;
    }
  }

  if (!humanCanAct()) return;

  const slide = hitSlideArrow(p);
  if (slide) {
    requestSlide(slide);
    return;
  }

  handleBoardClick(p);
});

canvas.addEventListener("pointermove", (event) => {
  let next = null;
  if (!overlay.classList.contains("visible") && humanCanAct()) {
    const slide = hitSlideArrow(pointerPosition(event));
    next = slide ? slide.fromTile : null;
  }
  if (next !== hoveredArrow) {
    hoveredArrow = next;
    canvas.style.cursor = next === null ? "default" : "pointer";
    render();
  }
});

canvas.addEventListener("pointerleave", () => {
  if (hoveredArrow === null) return;
  hoveredArrow = null;
  canvas.style.cursor = "default";
  render();
});

overlayContent.addEventListener("click", (event) => {
  if (event.target && event.target.id === "qr") {
    showQrFullscreen();
    return;
  }
  const btn = event.target.closest("button");
  if (!btn) return;
  if (handleOnlineAction(btn.dataset.action)) return;
  if (btn.dataset.mode) startGame(btn.dataset.mode);
  else if (btn.dataset.action === "again") startGame(mode);
  else if (btn.dataset.action === "close") closeResult();
  else if (btn.dataset.action === "menu") showMenu();
});

window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if (resultVisible && overlay.classList.contains("visible")) {
      event.preventDefault();
      closeResult();
    }
    return;
  }
  if (event.key === "Backspace") {
    if (mode === "online") return;
    event.preventDefault();
    if (overlay.classList.contains("visible")) return;
    if (pendingPromotion || pendingSlidePromotion) return;
    undoMove();
  }
});

state = createState();
recordPosition();
refreshLegal();
render();

const hashMatch = /#(o|a)=([A-Za-z0-9+/_=-]+)/.exec(location.hash);
if (hashMatch && hashMatch[1] === "o") {
  showOnlineJoin(hashMatch[2]);
} else {
  showMenu();
}