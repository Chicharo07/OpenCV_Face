/* =========================================================
   Detección robusta (blink / ceja ↑ / boca) con múltiples vías
   - Blink: EAR dinámico + ventana deslizante + per-ojo
   - Ceja: distancia ceja–iris (independiente del párpado)
   - Boca: MAR (apertura/anchura)
   - Calibración ~1.5s, suavizado, histeresis, refractario
   - POST por evento (MockAPI) con TOTALES acumulados
========================================================= */

const API_URL = "https://68b8998cb71540504328ab2f.mockapi.io/api/v1/gestos";

/* ---------- DOM ---------- */
const videoEl   = document.getElementById("video");
const canvasEl  = document.getElementById("output");
const ctx       = canvasEl.getContext("2d");

const dotEyesUp = document.getElementById("dotEyesUp");
const dotBlink  = document.getElementById("dotBlink");
const dotMouth  = document.getElementById("dotMouth");

const cntEyesUp = document.getElementById("cntEyesUp");
const cntBlink  = document.getElementById("cntBlink");
const cntMouth  = document.getElementById("cntMouthOpen");

const statusCam = document.getElementById("statusCam");
const envInfo   = document.getElementById("envInfo");

const btnRetry  = document.getElementById("btnReintentar");
const btnStop   = document.getElementById("btnDetener");

const errorOverlay = document.getElementById("errorOverlay");
const errorHuman   = document.getElementById("errorHuman");
const errorTech    = document.getElementById("errorTech");

/* ---------- Parámetros ---------- */
const CALIB_FRAMES = 45;          // ~1.5s
const SMOOTH_ALPHA = 0.35;
const BLINK_MIN_FR = 1;           // 1 frame para blinks muy rápidos
const BROW_MIN_FR  = 2;
const MOUTH_MIN_FR = 2;
const SHOW_DEBUG   = false;       // ponlo en true para afinar

const BROW_REFRACT_MS = 220;      // bloqueo ceja ↑ tras blink

/* Parpadeo adaptativo y “multi-trigger” */
const OPEN_EAR_EMA_ALPHA = 0.06;  // qué tan rápido se adapta el EAR abierto
const MIN_ABS_BLINK_CLOSE = 0.15; // mínimos absolutos de seguridad
const MIN_ABS_BLINK_OPEN  = 0.20;
const REL_CLOSE_FACTOR    = 0.62; // cierre ≈ 62% del EAR abierto
const REL_OPEN_FACTOR     = 0.85; // reapertura ≈ 85% del EAR abierto
const FAST_DROP_DELTA     = 0.05; // caída rápida mínima por frame
const WINDOW_SIZE         = 8;    // frames ventana deslizante
const DROP_FROM_PEAK      = 0.08; // caída desde pico reciente

let camera = null, mediaStream = null, running = false;
let counts = { eyesUp: 0, blink: 0, mouth: 0 };

/* Baselines y umbrales (tras calibrar) */
let base = { ear: null, brow: null, mar: null };
let thr  = {
  blinkLow: null, blinkHigh: null,
  browHigh: null, browLow: null,
  mouthHigh: null, mouthLow: null
};

/* Estados y suavizado */
let state = {
  blinkClosed: false, blinkBelow: 0,
  eyesUpActive: false, browAbove: 0, browBelow: 0,
  mouthActive: false, mouthAbove: 0, mouthBelow: 0
};
let smooth = { ear: null, brow: null, mar: null };

/* Variables extra para blink */
let lastBlinkAt = 0;
let openEarEMA = null;     // EAR “abierto” promedio móvil
let prevEar = null;        // para delta por frame
let earHist = [];          // ventana deslizante de EAR
let peakEar = null;        // pico antes de la caída (para validar blink)

/* ---------------- Utils UI + API ---------------- */
function setDot(el, on){ el.classList.toggle("dot-on",!!on); el.classList.toggle("dot-off",!on); }
function setStatus(t){ statusCam.textContent = t; }

/* --- POST de TOTALES acumulados en cada evento --- */
async function postTotals(label){
  const payload = {
    parpadeo: counts.blink,
    cejas: counts.eyesUp,
    boca: counts.mouth,
    fecha_hora: new Date().toISOString()
  };
  try{
    const r = await fetch(API_URL,{
      method:"POST",
      headers:{ "Content-Type":"application/json" },
      body: JSON.stringify(payload)
    });
    if(!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    const msg = label ? `EL USUARIO ${label.toUpperCase()}` : "EVENTO";
    envInfo.textContent = `${msg} → guardado: ${JSON.stringify(data)}`;
    console.log(msg, data);
  }catch(e){
    envInfo.textContent = `Fallo al guardar: ${e.message}`;
    console.error("POST fallo:", e);
  }
}

/* Llamar después de INCREMENTAR el contador */
async function fire(kind){
  if(kind==="blink"){
    counts.blink++;  cntBlink.textContent=counts.blink;
    lastBlinkAt = performance.now();
    await postTotals("parpadeo");   // <-- guarda totales
  }
  if(kind==="eyesUp"){
    counts.eyesUp++; cntEyesUp.textContent=counts.eyesUp;
    await postTotals("levantó la ceja"); // <-- guarda totales
  }
  if(kind==="mouth"){
    counts.mouth++;  cntMouth.textContent=counts.mouth;
    await postTotals("abrió la boca");   // <-- guarda totales
  }
}

/* Distancia en px entre landmarks normalizados [0..1] */
function d(a,b){ return Math.hypot((a.x-b.x)*canvasEl.width,(a.y-b.y)*canvasEl.height); }

/* EAR por ojo con landmarks MediaPipe */
function eyeEAR(lm, LorR){
  if(LorR==="L"){
    const h  = d(lm[33],lm[133]);              // ancho ojo izq
    const v1 = d(lm[159],lm[145]);             // verticales
    const v2 = d(lm[158],lm[153]);
    return (v1+v2)/(2*(h||1));
  }else{
    const h  = d(lm[263],lm[362]);             // ancho ojo der
    const v1 = d(lm[386],lm[374]);
    const v2 = d(lm[387],lm[373]);
    return (v1+v2)/(2*(h||1));
  }
}

/* Ceja–iris normalizado por ancho del ojo */
function browRaiseNorm(lm){
  const irisL = lm[468] || lm[159]; // fallback seguro
  const irisR = lm[473] || lm[386];

  const browLy = (lm[70].y + lm[63].y + lm[105].y) / 3;
  const browRy = (lm[300].y + lm[293].y + lm[334].y) / 3;

  const distL = Math.abs(browLy - irisL.y) * canvasEl.height;
  const distR = Math.abs(browRy - irisR.y) * canvasEl.height;

  const eyeWidthL = d(lm[33],  lm[133]);
  const eyeWidthR = d(lm[263], lm[362]);

  const nL = distL / (eyeWidthL || 1);
  const nR = distR / (eyeWidthR || 1);
  return (nL + nR) / 2;
}

/* MAR (apertura/anchura de boca) */
function mouthMAR(lm){
  const open  = d(lm[13], lm[14]);            // vertical (labio interno)
  const width = d(lm[78], lm[308]);           // comisuras
  return open / (width || 1);
}

/* ---------------- Cámara start/stop ---------------- */
async function startCamera(){
  try{
    setStatus("🎥 Inicializando…");
    errorOverlay.classList.add("d-none");

    mediaStream = await navigator.mediaDevices.getUserMedia({ video:{ facingMode:"user" }, audio:false });
    videoEl.srcObject = mediaStream;
    await videoEl.play();

    canvasEl.width  = videoEl.videoWidth;
    canvasEl.height = videoEl.videoHeight;

    const faceMesh = new FaceMesh({
      locateFile: f => `https://cdn.jsdelivr.net/npm/@mediapipe/face_mesh/${f}`
    });
    faceMesh.setOptions({
      maxNumFaces: 1,
      refineLandmarks: true, // iris 468/473
      minDetectionConfidence: 0.5,
      minTrackingConfidence: 0.5
    });
    faceMesh.onResults(onResults);

    camera = new Camera(videoEl,{
      onFrame: async()=>{ await faceMesh.send({ image: videoEl }); },
      width: canvasEl.width, height: canvasEl.height
    });
    camera.start();
    running = true;
    setStatus("🧭 Calibrando (mira al frente, ojos abiertos y boca cerrada) …");
  }catch(err){
    console.error(err);
    setStatus("⛔ Error");
    errorHuman.textContent = "Permite la cámara y cierra apps que la usen.";
    errorTech.textContent = String(err?.stack||err);
    errorOverlay.classList.remove("d-none");
  }
}

function stopCamera(){
  try{ if(camera && camera.stop) camera.stop(); }catch{};
  if(mediaStream){ mediaStream.getTracks().forEach(t=>t.stop()); }
  running = false;
  setStatus("⏹ Detenida");
}

/* Botones */
btnRetry.addEventListener("click", ()=>{
  if(running) stopCamera();

  // Reset
  setDot(dotEyesUp,false); setDot(dotBlink,false); setDot(dotMouth,false);
  counts = { eyesUp:0, blink:0, mouth:0 };
  cntEyesUp.textContent = "0"; cntBlink.textContent = "0"; cntMouth.textContent = "0";

  base = { ear:null, brow:null, mar:null };
  thr  = { blinkLow:null, blinkHigh:null, browHigh:null, browLow:null, mouthHigh:null, mouthLow:null };
  state= { blinkClosed:false, blinkBelow:0, eyesUpActive:false, browAbove:0, browBelow:0, mouthActive:false, mouthAbove:0, mouthBelow:0 };
  smooth= { ear:null, brow:null, mar:null };

  lastBlinkAt = 0; openEarEMA = null; prevEar = null; earHist = []; peakEar = null;

  startCamera();
});
btnStop.addEventListener("click", stopCamera);

/* ---------------- Calibración ---------------- */
let calibCount = 0, acc = { ear:0, brow:0, mar:0 };

function finalizeCalibration(){
  base.ear  = Math.max(0.18, acc.ear  / calibCount); // clip seguridad
  base.brow = acc.brow / calibCount;
  base.mar  = acc.mar  / calibCount;

  // Umbrales iniciales (se ajustan con EMA dinámico)
  thr.blinkLow  = Math.max(MIN_ABS_BLINK_CLOSE, base.ear * REL_CLOSE_FACTOR);
  thr.blinkHigh = Math.max(MIN_ABS_BLINK_OPEN,  base.ear * REL_OPEN_FACTOR);

  thr.browHigh  = base.brow * 1.12;
  thr.browLow   = base.brow * 1.05;

  thr.mouthHigh = base.mar * 1.70;
  thr.mouthLow  = base.mar * 1.35;

  openEarEMA = base.ear; // arrancamos EMA en baseline
  peakEar = base.ear;
  setStatus("▶️ Capturando");
}

/* ---------------- Pipeline de resultados ---------------- */
function onResults(results){
  ctx.save();
  ctx.clearRect(0,0,canvasEl.width,canvasEl.height);
  ctx.drawImage(results.image,0,0,canvasEl.width,canvasEl.height);

  const lm = results.multiFaceLandmarks?.[0];
  if(!lm){
    setDot(dotEyesUp,false); setDot(dotBlink,false); setDot(dotMouth,false);
    ctx.restore(); return;
  }

  // Métricas instantáneas
  const earL = eyeEAR(lm,"L");
  const earR = eyeEAR(lm,"R");
  const ear  = (earL + earR)/2;
  const brow = browRaiseNorm(lm);
  const mar  = mouthMAR(lm);

  // Calibración
  if(base.ear===null){
    acc.ear  += ear;
    acc.brow += brow;
    acc.mar  += mar;
    calibCount++;
    if(calibCount >= CALIB_FRAMES) finalizeCalibration();
    prevEar = ear; // preparar delta
    ctx.restore(); return;
  }

  // Suavizado
  smooth.ear  = smooth.ear  == null ? ear  : SMOOTH_ALPHA*ear  + (1-SMOOTH_ALPHA)*smooth.ear;
  smooth.brow = smooth.brow == null ? brow : SMOOTH_ALPHA*brow + (1-SMOOTH_ALPHA)*smooth.brow;
  smooth.mar  = smooth.mar  == null ? mar  : SMOOTH_ALPHA*mar  + (1-SMOOTH_ALPHA)*smooth.mar;

  // ======= Parpadeo: umbral dinámico + ventana + per-ojo =======
  const eyesClearlyOpen = smooth.ear > thr.blinkHigh;
  if(eyesClearlyOpen){
    openEarEMA = (1-OPEN_EAR_EMA_ALPHA)*openEarEMA + OPEN_EAR_EMA_ALPHA*smooth.ear;
    peakEar = Math.max(peakEar, smooth.ear);
  }

  const dynClose = Math.max(MIN_ABS_BLINK_CLOSE, openEarEMA * REL_CLOSE_FACTOR);
  const dynOpen  = Math.max(MIN_ABS_BLINK_OPEN,  openEarEMA * REL_OPEN_FACTOR);
  const dynClose2 = dynClose * 1.02;

  earHist.push(smooth.ear);
  if(earHist.length > WINDOW_SIZE) earHist.shift();
  const minEarWin = Math.min(...earHist);

  const earDropFrame = (prevEar!=null) ? (prevEar - smooth.ear) : 0;
  prevEar = smooth.ear;
  const dropFromPeak = (peakEar!=null) ? (peakEar - smooth.ear) : 0;
  if(eyesClearlyOpen) {
    peakEar = Math.max(peakEar, smooth.ear);
  } else if (smooth.ear > dynOpen) {
    peakEar = smooth.ear;
  }

  const closeInstant = (smooth.ear < dynClose) || (earDropFrame > FAST_DROP_DELTA);
  const closeByWindow = (minEarWin < dynClose2) && (dropFromPeak > DROP_FROM_PEAK);

  const dynCloseEye = Math.max(MIN_ABS_BLINK_CLOSE, openEarEMA * REL_CLOSE_FACTOR);
  const closeLeft  = (earL < dynCloseEye);
  const closeRight = (earR < dynCloseEye);
  const closePerEye = closeLeft || closeRight;

  if(closeInstant || closeByWindow || closePerEye){
    state.blinkBelow++;
    if(!state.blinkClosed && state.blinkBelow >= BLINK_MIN_FR){
      state.blinkClosed = true;
      setDot(dotBlink,true);
    }
  }else{
    if(state.blinkClosed && smooth.ear > dynOpen){
      // ← cuenta y ENVÍA TOTALES
      fire("blink");
    }
    state.blinkClosed = false;
    state.blinkBelow = 0;
    setDot(dotBlink,false);
  }

  // ======= Cejas ↑ (compuerta + refractario) =======
  const notInBlinkRefractory = (performance.now() - lastBlinkAt) > BROW_REFRACT_MS;
  if (eyesClearlyOpen && notInBlinkRefractory && smooth.brow > thr.browHigh) {
    state.browAbove++;
    if (!state.eyesUpActive && state.browAbove >= BROW_MIN_FR) {
      state.eyesUpActive = true;
      setDot(dotEyesUp, true);
      fire("eyesUp"); // ← ENVÍA TOTALES
    }
  } else if (smooth.brow < thr.browLow || !eyesClearlyOpen) {
    state.browBelow++;
    if (state.browBelow >= BROW_MIN_FR) {
      state.eyesUpActive = false;
      state.browAbove = 0;
      setDot(dotEyesUp, false);
    }
  } else {
    state.browBelow = 0;
  }

  // ======= Boca abierta (MAR) =======
  if(smooth.mar > thr.mouthHigh){
    state.mouthAbove++;
    if(!state.mouthActive && state.mouthAbove >= MOUTH_MIN_FR){
      state.mouthActive = true;
      setDot(dotMouth,true);
      fire("mouth"); // ← ENVÍA TOTALES
    }
  }else if(smooth.mar < thr.mouthLow){
    state.mouthBelow++;
    if(state.mouthBelow >= MOUTH_MIN_FR){
      state.mouthActive = false;
      state.mouthAbove = 0;
      setDot(dotMouth,false);
    }
  }else{
    state.mouthBelow = 0;
  }

  // ======= Debug opcional =======
  if(SHOW_DEBUG){
    ctx.fillStyle="rgba(0,0,0,.55)"; ctx.fillRect(8,8,360,110);
    ctx.fillStyle="#fff"; ctx.font="12px monospace";
    ctx.fillText(`EAR: ${smooth.ear.toFixed(3)}  dynC:${dynClose.toFixed(3)}  dynO:${dynOpen.toFixed(3)}`,14,26);
    ctx.fillText(`minWin:${minEarWin.toFixed(3)}  dropFrm:${earDropFrame.toFixed(3)}  dropPk:${dropFromPeak.toFixed(3)}`,14,44);
    ctx.fillText(`BROW:${smooth.brow.toFixed(3)}  H:${thr.browHigh.toFixed(3)}  open:${(smooth.ear>thr.blinkHigh)?"Y":"N"}`,14,62);
    ctx.fillText(`MAR: ${smooth.mar.toFixed(3)}  H:${thr.mouthHigh.toFixed(3)}`,14,80);
    ctx.fillText(`C: ${counts.blink}/${counts.eyesUp}/${counts.mouth} (parp/ceja/boca)`,14,98);
  }

  ctx.restore();
}

/* ---------------- Inicio ---------------- */
window.addEventListener("load", ()=>{
  envInfo.textContent = `POST a ${API_URL}`;
  startCamera();
});
