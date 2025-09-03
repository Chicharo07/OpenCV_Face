/* ===========================================
   Face Mesh + Gestos con calibración previa
   - Calibración robusta (2 s, mediana)
   - Parpadeo (EAR adaptativo + tiempos)
   - Cejas arriba (relativo al baseline + tiempos)
   - Boca abierta (como la tenías, con suavizado)
   - Recalibrar con tecla "C"
   =========================================== */

const video   = document.getElementById("video");
const canvas  = document.getElementById("output");
const ctx     = canvas.getContext("2d");

const dotEyesUp   = document.getElementById("dotEyesUp");
const dotBlink    = document.getElementById("dotBlink");
const dotMouth    = document.getElementById("dotMouth");
const cntEyesUp   = document.getElementById("cntEyesUp");
const cntBlink    = document.getElementById("cntBlink");
const cntMouth    = document.getElementById("cntMouthOpen");
const statusCam   = document.getElementById("statusCam");
const envInfo     = document.getElementById("envInfo");

const errorOverlay = document.getElementById("errorOverlay");
const errorHuman   = document.getElementById("errorHuman");
const errorTech    = document.getElementById("errorTech");
const btnReintentar = document.getElementById("btnReintentar");

/* ============ Helpers UI ============ */
function setDot(el, on) {
  el.classList.toggle("dot-on",  !!on);
  el.classList.toggle("dot-off", !on);
}

/* ============ Estado y umbrales base ============ */
let counters = { eyesUp: 0, blink: 0, mouth: 0 };
let state = { eyesUpActive: false, blinkActiveL: false, blinkActiveR: false, mouthActive: false };

/* Boca abierta (conservamos tus umbrales fijos) */
const THRESH = {
  MOUTH_ON:  0.32,
  MOUTH_OFF: 0.26,
};

/* ===== Adaptativos y tiempos ===== */
const CALIBRATION_MS = 2000;   // 2 s mirando normal
const SMOOTH_ALPHA   = 0.5;
const MIN_BLINK_MS   = 80;
const REFRACT_BLINK  = 280;
const MIN_EYESUP_MS  = 140;
const REFRACT_EYESUP = 350;

/* Factores relativos a baseline */
const BLINK_DROP_ON_FACTOR  = 0.56; // EAR < base*0.56 -> cerrar
const BLINK_OPEN_OFF_FACTOR = 0.84; // EAR > base*0.84 -> abrir
const EYESUP_REL_ON  = 0.30;        // +30% sobre baseline -> ON
const EYESUP_REL_OFF = 0.14;        // <= +14% -> OFF

/* Tiempos y baseline */
let lastBlinkEdgeTs = 0;
let blinkDownTs = null;
let lastEyesUpEventTs = 0;
let eyesUpStartTs = null;

let baseline = { earL: null, earR: null, eyesUpRatio: null };

/* Calibración */
let calibrating = true;
let calStartTs = performance.now();
const calBuf = { earL: [], earR: [], eyesUpRatio: [] };

/* Suavizado exponencial */
function smooth(prev, next, alpha = SMOOTH_ALPHA) {
  if (prev == null) return next;
  return prev * (1 - alpha) + next * alpha;
}
let smoothers = { earL: null, earR: null, mar: null, ratioEyesUp: null };

/* ============ Geometría / utilidades ============ */
function dist(a, b) {
  const dx = a.x - b.x, dy = a.y - b.y;
  return Math.hypot(dx, dy);
}

/* Landmarks relevantes (MediaPipe 468 pts) */
const LM = {
  L: { OUT: 33, IN: 133, TOP: 159, BOT: 145, BROW: [70, 63, 105] },
  R: { OUT: 362, IN: 263, TOP: 386, BOT: 374, BROW: [300, 293, 334] },
  MOUTH: { TOP: 13, BOT: 14, LEFT: 61, RIGHT: 291 },
};

/* EAR (Eye Aspect Ratio simplificado) */
function eyeEAR(landmarks, side) {
  const t = landmarks[side.TOP];
  const b = landmarks[side.BOT];
  const inner = landmarks[side.IN];
  const outer = landmarks[side.OUT];
  const vert = dist(t, b);
  const horiz = dist(inner, outer);
  return vert / Math.max(horiz, 1e-6);
}

/* MAR (Mouth Aspect Ratio) */
function mouthMAR(landmarks) {
  const top = landmarks[LM.MOUTH.TOP];
  const bot = landmarks[LM.MOUTH.BOT];
  const left = landmarks[LM.MOUTH.LEFT];
  const right = landmarks[LM.MOUTH.RIGHT];
  const vert = dist(top, bot);
  const horiz = dist(left, right);
  return vert / Math.max(horiz, 1e-6);
}

/* Métrica “cejas arriba” (promedio en ambos ojos)
   ratio = (eyeTopY - browY) / eyeHeight
*/
function eyesUpRatio(landmarks) {
  function sideRatio(side, browIdxs) {
    const eyeTop = landmarks[side.TOP];
    const eyeBot = landmarks[side.BOT];
    const browY = browIdxs.map(i => landmarks[i].y).reduce((a, b) => a + b, 0) / browIdxs.length;
    const eyeTopY = eyeTop.y;
    const eyeHeight = Math.abs(eyeBot.y - eyeTopY) + 1e-6;
    const num = eyeTopY - browY; // mayor si la ceja sube (browY menor)
    return num / eyeHeight;
  }
  const rL = sideRatio(LM.L, LM.L.BROW);
  const rR = sideRatio(LM.R, LM.R.BROW);
  return (rL + rR) / 2;
}

/* Estadísticos robustos */
function median(arr) {
  if (!arr.length) return null;
  const a = arr.slice().sort((x, y) => x - y);
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

/* ======== MediaPipe (cámara SIN cambios) ======== */
const faceMesh = new FaceMesh({
  locateFile: (f) => `https://cdn.jsdelivr.net/npm/@mediapipe/face_mesh@0.4/${f}`
});
faceMesh.setOptions({
  maxNumFaces: 1,
  refineLandmarks: true,
  minDetectionConfidence: 0.5,
  minTrackingConfidence: 0.5,
});
faceMesh.onResults(onResults);

/* Cámara (no modificar) */
const camera = new Camera(video, {
  onFrame: async () => { await faceMesh.send({ image: video }); },
  width: 640,
  height: 480
});

async function start() {
  try {
    statusCam.textContent = "🎥 Iniciando cámara…";
    errorOverlay.classList.add("d-none");
    await camera.start();
    statusCam.textContent = "⚙️ Calibrando… mira normal 2s";
    envInfo.textContent = `${navigator.userAgent}`;
    beginCalibration(); // << arranca calibración previa
  } catch (err) {
    statusCam.textContent = "❌ Error cámara";
    errorOverlay.classList.remove("d-none");
    errorHuman.textContent = "No se pudo acceder a la cámara.";
    errorTech.textContent = (err && (err.stack || err.message)) || String(err);
  }
}
start();
btnReintentar.addEventListener("click", start);

/* Recalibrar con tecla C */
window.addEventListener("keydown", (e) => {
  if (e.key.toLowerCase() === "c") beginCalibration();
});

/* ======== Calibración ======== */
function resetCountersAndState() {
  counters = { eyesUp: 0, blink: 0, mouth: 0 };
  cntBlink.textContent = "0";
  cntEyesUp.textContent = "0";
  cntMouth.textContent = "0";
  state = { eyesUpActive: false, blinkActiveL: false, blinkActiveR: false, mouthActive: false };
}

function beginCalibration() {
  calibrating = true;
  calStartTs = performance.now();
  calBuf.earL = []; calBuf.earR = []; calBuf.eyesUpRatio = [];
  baseline = { earL: null, earR: null, eyesUpRatio: null };
  resetCountersAndState();
  statusCam.textContent = "⚙️ Calibrando… mira normal 2s";
}

/* ============ Lógica por frame ============ */
function onResults(res) {
  try {
    const { image, multiFaceLandmarks } = res;

    // Ajustar canvas al frame entrante
    canvas.width  = image.width;
    canvas.height = image.height;

    // Dibujar frame base
    ctx.save();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);

    if (!multiFaceLandmarks || !multiFaceLandmarks.length) {
      setDot(dotEyesUp, false);
      setDot(dotBlink,  false);
      setDot(dotMouth,  false);
      drawCalibrationOverlay(); // por si está calibrando
      ctx.restore();
      return;
    }

    const lm = multiFaceLandmarks[0];

    // ----- Métricas (suavizadas) -----
    let earL = eyeEAR(lm, LM.L);
    let earR = eyeEAR(lm, LM.R);
    earL = smoothers.earL = smooth(smoothers.earL, earL);
    earR = smoothers.earR = smooth(smoothers.earR, earR);

    let mar = mouthMAR(lm);
    mar = smoothers.mar = smooth(smoothers.mar, mar, 0.4);

    let rEyesUp = eyesUpRatio(lm);
    rEyesUp = smoothers.ratioEyesUp = smooth(smoothers.ratioEyesUp, rEyesUp, 0.4);

    // ----- Fase de calibración -----
    if (calibrating) {
      const elapsed = performance.now() - calStartTs;
      // Guardar muestras (filtra parpadeo fuerte para baseline EAR)
      const earAvg = (earL + earR) / 2;
      calBuf.earL.push(earL);
      calBuf.earR.push(earR);
      calBuf.eyesUpRatio.push(rEyesUp);

      statusCam.textContent = `⚙️ Calibrando… ${Math.max(0, (CALIBRATION_MS - elapsed) / 1000).toFixed(1)}s`;
      drawCalibrationOverlay();
      if (elapsed >= CALIBRATION_MS) {
        // Medianas para baseline robusto
        baseline.earL = median(calBuf.earL) || earL;
        baseline.earR = median(calBuf.earR) || earR;
        baseline.eyesUpRatio = median(calBuf.eyesUpRatio) || rEyesUp;
        calibrating = false;
        statusCam.textContent = "✅ Listo (C para recalibrar)";
      }
      ctx.restore();
      return; // no contar durante calibración
    }

    // ====== PARPADEO (baseline + tiempos) ======
    const earAvg      = (earL + earR) / 2;
    const earBaseAvg  = (baseline.earL + baseline.earR) / 2;
    const blinkOn     = earAvg < (earBaseAvg * BLINK_DROP_ON_FACTOR);
    const blinkOff    = earAvg > (earBaseAvg * BLINK_OPEN_OFF_FACTOR);

    const wasBlinking = state.blinkActiveL && state.blinkActiveR;
    const blinkingNow = blinkOn ? true : (blinkOff ? false : wasBlinking);

    const now = performance.now();
    if (!wasBlinking && blinkingNow) {
      blinkDownTs = now; // inicio cierre
    }
    if (wasBlinking && !blinkingNow) {
      const dur = blinkDownTs ? (now - blinkDownTs) : 0;
      if (dur >= MIN_BLINK_MS && (now - lastBlinkEdgeTs) >= REFRACT_BLINK) {
        counters.blink++;
        cntBlink.textContent = counters.blink;
        lastBlinkEdgeTs = now;
      }
      blinkDownTs = null;
    }
    state.blinkActiveL = blinkingNow;
    state.blinkActiveR = blinkingNow;
    setDot(dotBlink, blinkingNow);

    // ====== BOCA (igual que tenías) ======
    const mouthNow = mar > THRESH.MOUTH_ON ? true
                     : mar < THRESH.MOUTH_OFF ? false
                     : state.mouthActive;
    if (!state.mouthActive && mouthNow) {
      counters.mouth++;
      cntMouth.textContent = counters.mouth;
    }
    state.mouthActive = mouthNow;
    setDot(dotMouth, mouthNow);

    // ====== CEJAS ARRIBA (relativo al baseline + tiempos) ======
    const relEyesUp = (rEyesUp - baseline.eyesUpRatio) / Math.max(baseline.eyesUpRatio, 1e-6);
    const eyesUpOn  = relEyesUp >= EYESUP_REL_ON;
    const eyesUpOff = relEyesUp <= EYESUP_REL_OFF;

    const wasEyesUp = state.eyesUpActive;
    const eyesUpNow = eyesUpOn ? true : (eyesUpOff ? false : wasEyesUp);

    if (!wasEyesUp && eyesUpNow) {
      eyesUpStartTs = now;
    }
    if (wasEyesUp && !eyesUpNow) {
      const dur = eyesUpStartTs ? (now - eyesUpStartTs) : 0;
      if (dur >= MIN_EYESUP_MS && (now - lastEyesUpEventTs) >= REFRACT_EYESUP) {
        counters.eyesUp++;
        cntEyesUp.textContent = counters.eyesUp;
        lastEyesUpEventTs = now;
      }
      eyesUpStartTs = null;
    }
    state.eyesUpActive = eyesUpNow;
    setDot(dotEyesUp, eyesUpNow);

    // ----- Landmarks opcionales (seguro) -----
    try {
      if (typeof drawConnectors === "function") {
        drawConnectors(ctx, lm, FaceMesh.FACE_CONNECTIONS, { color: '#00FF00', lineWidth: 0.5 });
      }
    } catch (e) { console.warn("Dibujo landmarks falló:", e); }

    ctx.restore();
  } catch (err) {
    console.error("onResults error:", err);
  }
}

/* Overlay de calibración sobre el canvas */
function drawCalibrationOverlay() {
  if (!calibrating) return;
  ctx.save();
  ctx.fillStyle = "rgba(0,0,0,0.35)";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#fff";
  ctx.font = "16px system-ui, -apple-system, Segoe UI, Roboto";
  ctx.textAlign = "center";
  ctx.fillText("Calibración: mira al frente con expresión neutra", canvas.width/2, canvas.height/2 - 10);
  ctx.fillText("No levantes cejas ni parpadees a propósito", canvas.width/2, canvas.height/2 + 12);
  ctx.restore();
}
