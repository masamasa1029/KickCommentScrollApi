// ==UserScript==
// @name         Kickコメントスクロール（API版）
// @namespace    masamasa1029.kick-comment-scroll-api
// @version      0.2.8
// @description  Kick のライブチャットをニコニコ風に動画上へ流す（Canvas 描画、コメントは API / Pusher から取得）。
// @author       masamasa1029
// @match        https://kick.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @license      MIT
// @updateURL    https://raw.githubusercontent.com/masamasa1029/KickCommentScrollApi/main/KickCommentScrollApi.user.js
// @downloadURL  https://raw.githubusercontent.com/masamasa1029/KickCommentScrollApi/main/KickCommentScrollApi.user.js
// @noframes
// ==/UserScript==

"use strict";

/*
 * 用語ガイド
 * - セグメント: コメント本文を順番どおりに並べた部品。テキスト部品と画像部品がある
 * - スプライト: コメント1件分をあらかじめ描いておいたオフスクリーン Canvas。
 *   毎フレームの描画はスプライトを貼るだけにして負荷を下げる
 * - レーン: コメントが流れる横の帯。上から順に空きを探す
 * - エモート: Kick のスタンプ画像。行の中では data-emote-id 付きの span で表される
 * - バッキングストア: Canvas の実ピクセル数。CSS サイズとは別に管理する
 */

const SETTINGS_STORAGE_KEY = "settings.v1";

/** 設定の初期値。設定パネルの項目と1対1で対応する */
const DEFAULT_SETTINGS = {
  fontSize: 40, // フォントサイズ (px)
  fontFamily: "Meiryo", // フォント名 (Twitch 版と同一の扱い)
  opacity: 0.45, // 透過度 (0〜1)
  durationSec: 3.5, // 横切る時間 (秒)
  outlineWidth: 3, // 縁取りの太さ (px)
  textColor: "white", // 文字色 (CSS の色指定)
  outlineColor: "black", // 縁取り色 (CSS の色指定)
  imageScale: 1, // 画像の大きさ (倍率)
  canvasMaxWidth: 1920, // Canvas 最大幅 (0 = 無制限)
  laneCount: "", // レーン数 (空欄 = 自動)。数値が入ればその値を使う
  verticalMargin: 10, // 上下マージン (px)。動画の上下端から開ける余白
  laneMode: "spread", // レーン配置モード: "top" = 上から優先 / "spread" = 均等にばらける / "sequential" = 上から順番
  overflowMode: "overlap", // レーンが埋まっているとき: "wait" = 空くまで待つ / "overlap" = 重ねて流す / "drop" = 捨てる
  overflowGraceSec: 2, // "overlap" / "drop" で、処分する前に空きを待つ猶予 (秒)
  showImages: true, // 画像 (エモート) を表示
  animateStamps: true, // 動くスタンプを動かす
};

/** 現在有効な設定 (読み込み時に保存値で上書きされる) */
let settings = { ...DEFAULT_SETTINGS };

/** 設定値を取りうる範囲に丸める (保存値とフォーム入力の両方に使う) */
function normalizeSettings() {
  if (
    settings.laneMode !== "top" &&
    settings.laneMode !== "spread" &&
    settings.laneMode !== "sequential"
  ) {
    settings.laneMode = DEFAULT_SETTINGS.laneMode;
  }
  if (
    settings.overflowMode !== "wait" &&
    settings.overflowMode !== "overlap" &&
    settings.overflowMode !== "drop"
  ) {
    settings.overflowMode = DEFAULT_SETTINGS.overflowMode;
  }
  settings.fontFamily =
    String(settings.fontFamily)
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .trim()
      .slice(0, 100) || DEFAULT_SETTINGS.fontFamily;
  settings.fontSize = Math.min(120, Math.max(8, settings.fontSize));
  settings.opacity = Math.min(1, Math.max(0, settings.opacity));
  settings.durationSec = Math.min(30, Math.max(0.5, settings.durationSec));
  settings.overflowGraceSec = Math.min(5, Math.max(0, settings.overflowGraceSec));
  settings.outlineWidth = Math.min(20, Math.max(0, settings.outlineWidth));
  settings.imageScale = Math.min(4, Math.max(0.1, settings.imageScale));
  settings.canvasMaxWidth = Math.max(0, settings.canvasMaxWidth);
  settings.verticalMargin = Math.min(200, Math.max(0, settings.verticalMargin));
}

/**
 * 保存済み設定を GM ストレージから読み込む。
 * 型が合わない項目は初期値のままにして、壊れた保存値で止まらないようにする。
 */
function loadSettings() {
  try {
    const savedText = GM_getValue(SETTINGS_STORAGE_KEY, "");
    if (!savedText) return;
    const saved = JSON.parse(savedText);
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (saved[key] === undefined) continue;
      if (typeof saved[key] !== typeof DEFAULT_SETTINGS[key]) continue;
      settings[key] = saved[key];
    }
    normalizeSettings();
  } catch (error) {
    console.warn("[KickScrollApi] 設定の読み込みに失敗:", error);
  }
}

/** 現在の設定を GM ストレージへ保存する */
function saveSettings() {
  GM_setValue(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
}

// ---------------------------------------------------------------------------
// 全体の状態
// ---------------------------------------------------------------------------

const state = {
  videoElement: null, // 現在オーバーレイ対象にしている <video>
  canvas: null, // オーバーレイ用 Canvas
  canvasContext: null,
  canvasCssWidth: 0, // Canvas の CSS 上の大きさ
  canvasCssHeight: 0,
  canvasScale: 1, // バッキングストア / CSS サイズ の倍率
  resizeObserver: null,
  resizeObservedVideo: null,
  activeComments: [], // 画面を流れている最中のコメント
  pendingComments: [], // レーンの空き待ちコメント
  sequentialNextLaneIndex: 0, // "sequential" モードで次に試すレーン
  animationFrameId: 0, // 0 = 描画ループ停止中
  lastFrameTime: 0,
  currentUrl: location.href,
};

const PENDING_LIMIT = 80; // 空き待ちの上限。超えたら古いものから捨てる
const SPRITES_PER_FRAME = 3; // 1フレームで作るスプライトの上限 (バースト対策)
const MAX_SPRITE_WIDTH = 6000; // スプライト幅の上限 (px)。極端に長いコメント対策

/**
 * Canvas 用のフォント指定を作る (Twitch 版と同じ作り)。
 * フォント名を引用符で囲み、汎用の sans-serif を後ろに付ける。
 */
function canvasFontFamily(value) {
  return `"${String(value).replace(/["\\]/g, "\\$&")}", sans-serif`;
}

/** 現在の設定でのフォント指定文字列 (太字固定) */
function currentFontSpec() {
  return `bold ${settings.fontSize}px ${canvasFontFamily(settings.fontFamily)}`;
}

/** レーン1本の高さ (px)。文字サイズから決める */
function laneHeightPx() {
  return Math.ceil(settings.fontSize * 1.35);
}

/** 有効なレーン数。設定が空欄なら、上下マージンを除いた高さから自動で決める */
function effectiveLaneCount() {
  const configured = Number.parseInt(settings.laneCount, 10);
  if (Number.isFinite(configured) && configured > 0) return configured;
  const innerHeight = state.canvasCssHeight - settings.verticalMargin * 2;
  if (innerHeight <= 0) return 1;
  return Math.max(1, Math.floor(innerHeight / laneHeightPx()));
}

// ---------------------------------------------------------------------------
// 画像キャッシュ (静止画)
// ---------------------------------------------------------------------------

/** URL → { image, loaded, failed } 。静止画としての読み込み状態を持つ */
const imageCache = new Map();

/**
 * エモート画像の読み込み状態を返す。未登録なら読み込みを開始する。
 * 読み込みが終わったら、その画像を使うスプライトを作り直させる。
 */
function getImageEntry(imageUrl) {
  let entry = imageCache.get(imageUrl);
  if (entry) return entry;
  entry = { image: new Image(), loaded: false, failed: false };
  entry.image.crossOrigin = "anonymous";
  entry.image.onload = () => {
    entry.loaded = true;
    markSpritesForRebuild(imageUrl);
  };
  entry.image.onerror = () => {
    entry.failed = true;
  };
  entry.image.src = imageUrl;
  imageCache.set(imageUrl, entry);
  return entry;
}

/** 画像のアスペクト比 (幅/高さ)。未読み込みなら 1、極端な比率は丸める */
function imageAspectRatio(entry) {
  if (!entry.loaded || !entry.image.naturalHeight) return 1;
  const ratio = entry.image.naturalWidth / entry.image.naturalHeight;
  return Math.min(4, Math.max(0.25, ratio));
}

/** 指定 URL の画像を使うコメントのスプライトを、次フレームで作り直す対象にする */
function markSpritesForRebuild(imageUrl) {
  for (const comment of [...state.pendingComments, ...state.activeComments]) {
    if (comment.usesImages.has(imageUrl)) comment.spriteDirty = true;
  }
}

// ---------------------------------------------------------------------------
// アニメーションスタンプ (ImageDecoder)
// ---------------------------------------------------------------------------

const ANIM_CACHE_LIMIT = 32; // フレームを保持するエモートの上限件数

/** URL → アニメーション登録情報 */
const animationCache = new Map();

/**
 * アニメーション登録情報:
 * - status: "loading" | "ready" | "still" | "failed"
 * - frames: [{ frame (VideoFrame), durationMs }]、still のときは空
 * - totalDurationMs: 1ループの長さ
 * - retired: キャッシュから外れた印。使っているコメントが無くなったらフレームを閉じる
 * - framesClosed: フレームを閉じ済みかどうか
 */

/** バイト列の先頭から画像形式を見分ける (サーバーの Content-Type が当てにならないため) */
function sniffImageType(bytes) {
  const text4 = String.fromCharCode(...bytes.slice(0, 4));
  if (text4.startsWith("GIF8")) return "image/gif";
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
  if (text4 === "RIFF") return "image/webp";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  return "";
}

/**
 * エモートのアニメーション情報を返す。未登録ならデコードを開始する。
 * 動かす設定が無効なときや ImageDecoder が無い環境では null を返し、静止画に任せる。
 */
function getAnimationEntry(imageUrl) {
  if (!settings.animateStamps) return null;
  if (typeof ImageDecoder !== "function") return null;
  let entry = animationCache.get(imageUrl);
  if (entry) return entry;
  entry = {
    status: "loading",
    frames: [],
    totalDurationMs: 0,
    retired: false,
    framesClosed: false,
  };
  animationCache.set(imageUrl, entry);
  decodeAnimation(imageUrl, entry);
  return entry;
}

/** エモートを取得して全フレームをデコードする。1フレームだけなら静止画扱いにする */
async function decodeAnimation(imageUrl, entry) {
  try {
    const response = await fetch(imageUrl);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const imageType = sniffImageType(bytes);
    if (!imageType) throw new Error("unknown image type");
    const decoder = new ImageDecoder({ data: bytes, type: imageType });
    // トラック情報 (フレーム数) が揃うまで待つ。
    // decoder.completed だけでは selectedTrack がまだ空のことがあり、
    // 動く GIF を静止画と誤判定してしまう (実測で確認済み)。
    await decoder.tracks.ready;
    const frameCount = decoder.tracks.selectedTrack?.frameCount ?? 0;
    if (frameCount <= 1) {
      entry.status = "still";
      decoder.close();
      // 静止画と分かったので、空けておいた枠へ焼き直させる
      markSpritesForRebuild(imageUrl);
      return;
    }
    const frames = [];
    let totalDurationMs = 0;
    for (let index = 0; index < frameCount; index++) {
      if (entry.retired) {
        // デコード中にキャッシュから外れたら、作った分を閉じて中断する
        for (const item of frames) item.frame.close();
        decoder.close();
        entry.status = "failed";
        return;
      }
      const result = await decoder.decode({ frameIndex: index });
      const durationMs = Math.max(20, (result.image.duration ?? 100000) / 1000);
      frames.push({ frame: result.image, durationMs });
      totalDurationMs += durationMs;
    }
    decoder.close();
    entry.frames = frames;
    entry.totalDurationMs = totalDurationMs;
    entry.status = "ready";
    enforceAnimationCacheLimit();
  } catch {
    entry.status = "failed";
    // デコードできない場合は静止画に切り替えるため、枠へ焼き直させる
    markSpritesForRebuild(imageUrl);
  }
}

/**
 * フレーム保持中の登録が上限を超えたら、古いものから引退させる。
 * 引退した登録のフレームは、使用中のコメントが無くなった時点で閉じる
 * (使用中フレームを閉じると描画が例外で止まるため、即時には閉じない)。
 */
function enforceAnimationCacheLimit() {
  const frameHolders = [...animationCache.entries()].filter(
    ([, entry]) => entry.frames.length > 0 && !entry.retired,
  );
  while (frameHolders.length > ANIM_CACHE_LIMIT) {
    const [url, entry] = frameHolders.shift();
    entry.retired = true;
    animationCache.delete(url);
    closeRetiredAnimationIfUnused(entry);
  }
}

/** 引退した登録が、表示中・待ち行列のどのコメントからも使われていなければフレームを閉じる */
function closeRetiredAnimationIfUnused(entry) {
  if (!entry.retired || entry.framesClosed) return;
  const stillUsed = [...state.pendingComments, ...state.activeComments].some(
    (comment) => comment.animationEntries.has(entry),
  );
  if (stillUsed) return;
  for (const item of entry.frames) item.frame.close();
  entry.frames = [];
  entry.framesClosed = true;
}

/** コメントが画面を出たときに、そのコメントが使っていた引退済み登録を閉じる */
function releaseCommentAnimations(comment) {
  const entries = [...comment.animationEntries];
  // 先に自分の参照を外してから「まだ使われているか」を判定する
  // (自分の参照が残っていると、永遠に使用中と判定されて閉じられないため)
  comment.animationEntries.clear();
  for (const entry of entries) {
    if (entry.retired) closeRetiredAnimationIfUnused(entry);
  }
}

/**
 * 指定時刻に表示すべきフレームを返す。
 * 位相はページ全体の時計で決めるので、同じエモートは画面内で同期して動く。
 */
function currentAnimationFrame(entry, nowMs) {
  if (!entry || entry.status !== "ready" || entry.framesClosed) return null;
  if (entry.frames.length === 0 || entry.totalDurationMs <= 0) return null;
  let position = nowMs % entry.totalDurationMs;
  for (const item of entry.frames) {
    if (position < item.durationMs) return item.frame;
    position -= item.durationMs;
  }
  return entry.frames[0].frame;
}

// ---------------------------------------------------------------------------
// テキスト計測とスプライト生成
// ---------------------------------------------------------------------------

/** 計測専用の Canvas コンテキスト。フォントを変えたらキャッシュは無効になる */
const measureContext = document.createElement("canvas").getContext("2d");
const textWidthCache = new Map();
let measureFontSpec = "";

/** テキストの描画幅を測る (同じ文字列はキャッシュから返す) */
function measureTextWidth(text) {
  const fontSpec = currentFontSpec();
  if (fontSpec !== measureFontSpec) {
    measureFontSpec = fontSpec;
    textWidthCache.clear();
    measureContext.font = fontSpec;
  }
  let width = textWidthCache.get(text);
  if (width === undefined) {
    width = measureContext.measureText(text).width;
    if (textWidthCache.size > 500) textWidthCache.clear();
    textWidthCache.set(text, width);
  }
  return width;
}

/** 画像部品の表示高さ (px) */
function imageDisplayHeight() {
  return settings.fontSize * settings.imageScale;
}

/**
 * コメントオブジェクトを作る。
 * - segments: 本文の部品列 [{ type: "text", text } | { type: "image", src, name }]
 * - parts: スプライト内の配置 [{ segment, offsetX, width }] (CSS px 基準)
 * - sprite: 描き上がったオフスクリーン Canvas (未完成なら null)
 * - usesImages: 使っている画像 URL の集合 (読み込み完了時の作り直し判定用)
 * - animationEntries: 使っているアニメーション登録の集合 (後片付け用)
 */
function createComment(segments) {
  const comment = {
    segments,
    parts: [],
    sprite: null,
    spriteDirty: true,
    spritePadding: 0,
    usesImages: new Set(
      segments
        .filter((segment) => segment.type === "image")
        .map((segment) => segment.src),
    ),
    animationEntries: new Set(),
    width: 0, // コメント全体の幅 (CSS px)
    positionX: 0, // 左端の現在位置 (CSS px)
    speedPerSec: 0, // 移動速度 (px/秒)
    laneIndex: -1,
    queuedAt: performance.now(), // 待ち行列に入った時刻 (猶予の判定用)
  };
  return comment;
}

/** 画像が絡む境目に空ける隙間の幅 (フォントサイズの15%、最低2px) */
function segmentGapWidth() {
  return Math.max(2, settings.fontSize * 0.15);
}

/**
 * 部品列の配置 (幅と並び) を計算する。
 * 画像の比率は読み込み後に変わることがあるので、スプライト生成のたびに計算し直す。
 */
function layoutCommentParts(comment) {
  const parts = [];
  let offsetX = 0;
  const imageHeight = imageDisplayHeight();
  let previousSegment = null;
  for (const segment of comment.segments) {
    if (offsetX >= MAX_SPRITE_WIDTH) break;
    // 画像が絡む境目には隙間を空ける (テキスト同士の境目には空けない)
    if (
      previousSegment &&
      (previousSegment.type === "image" || segment.type === "image")
    ) {
      offsetX += segmentGapWidth();
    }
    if (segment.type === "text") {
      const width = measureTextWidth(segment.text);
      parts.push({ segment, offsetX, width, animationEntry: null });
      offsetX += width;
    } else {
      const entry = getImageEntry(segment.src);
      if (entry.failed) {
        // 読めなかった画像は名前テキストに置き換える
        const width = measureTextWidth(segment.name);
        parts.push({
          segment: { type: "text", text: segment.name },
          offsetX,
          width,
          animationEntry: null,
        });
        offsetX += width;
        previousSegment = segment;
        continue;
      }
      const width = imageHeight * imageAspectRatio(entry);
      parts.push({ segment, offsetX, width, animationEntry: null });
      offsetX += width;
    }
    previousSegment = segment;
  }
  comment.parts = parts;
  comment.width = offsetX;
}

/**
 * コメントのスプライトを生成する。
 * テキストと静止画を焼き込み、動くスタンプの場所は空けておく。
 * 空けた場所には描画ループが現在フレームを直接描く。
 */
function buildCommentSprite(comment) {
  layoutCommentParts(comment);
  // 作り直しの前に、前のスプライトが使っていたアニメーション登録を解放する
  // (引退済みで他に使うコメントが無ければ、ここでフレームが閉じられる)
  releaseCommentAnimations(comment);
  const scale = state.canvasScale;
  const padding = Math.ceil(settings.outlineWidth) + 2;
  const spriteWidthCss = Math.ceil(comment.width) + padding * 2;
  const spriteHeightCss = laneHeightPx();
  const sprite = document.createElement("canvas");
  sprite.width = Math.max(1, Math.round(spriteWidthCss * scale));
  sprite.height = Math.max(1, Math.round(spriteHeightCss * scale));
  const context = sprite.getContext("2d");
  context.scale(scale, scale);
  context.font = currentFontSpec();
  context.textBaseline = "middle";
  context.lineJoin = "round";

  const imageHeight = imageDisplayHeight();
  const imageTop = (spriteHeightCss - imageHeight) / 2;
  const textCenterY = spriteHeightCss / 2;

  for (const part of comment.parts) {
    const drawX = padding + part.offsetX;
    if (part.segment.type === "text") {
      if (settings.outlineWidth > 0) {
        context.strokeStyle = settings.outlineColor;
        context.lineWidth = settings.outlineWidth * 2;
        context.strokeText(part.segment.text, drawX, textCenterY);
      }
      context.fillStyle = settings.textColor;
      context.fillText(part.segment.text, drawX, textCenterY);
    } else {
      const animationEntry = getAnimationEntry(part.segment.src);
      if (
        animationEntry &&
        animationEntry.status !== "still" &&
        animationEntry.status !== "failed"
      ) {
        // 動く (可能性がある) スタンプはスプライトに焼き込まない。
        // 静止画を焼いた上に現在フレームを重ねると、フレームの透明な部分から
        // 1フレーム目が透けて二重映りになるため、枠だけ空けておき、
        // 描画ループ側で静止画または現在フレームを直接描く。
        part.animationEntry = animationEntry;
        comment.animationEntries.add(animationEntry);
      } else {
        const entry = getImageEntry(part.segment.src);
        if (entry.loaded) {
          context.drawImage(
            entry.image,
            drawX,
            imageTop,
            part.width,
            imageHeight,
          );
        }
      }
    }
  }

  comment.sprite = sprite;
  comment.spritePadding = padding;
  comment.spriteDirty = false;
}

// ---------------------------------------------------------------------------
// レーン配置と描画ループ
// ---------------------------------------------------------------------------

/**
 * そのレーンに新しいコメントを出せるか判定する。
 * 前のコメントが画面に全部入りきっていて、かつ画面を出るまでに追いつかないこと。
 */
function canPlaceInLane(laneLastComment, newComment) {
  if (!laneLastComment) return true;
  const canvasWidth = state.canvasCssWidth;
  const lastTail = laneLastComment.positionX + laneLastComment.width;
  if (lastTail >= canvasWidth) return false; // まだ入りきっていない
  if (newComment.speedPerSec <= laneLastComment.speedPerSec) return true;
  // 追いつくまでの時間 vs 前のコメントが画面を出るまでの時間
  const gap = canvasWidth - lastTail;
  const catchUpSec =
    gap / (newComment.speedPerSec - laneLastComment.speedPerSec);
  const exitSec = lastTail / laneLastComment.speedPerSec;
  return catchUpSec > exitSec;
}

/**
 * 待ち行列の先頭から、置けるコメントをレーンへ出す。
 * overflowMode が "wait" のときは空くまで待ち続ける。"drop" /
 * "overlap" のときは overflowGraceSec の猶予だけ待ち、過ぎても
 * 置けない先頭コメントを捨てる／重ねて出す。
 */
function placePendingComments() {
  const laneCount = effectiveLaneCount();
  const laneLastComments = new Array(laneCount).fill(null);
  for (const comment of state.activeComments) {
    if (comment.laneIndex < laneCount) {
      laneLastComments[comment.laneIndex] = comment;
    }
  }
  const now = performance.now();
  const graceMillis = settings.overflowGraceSec * 1000;

  while (state.pendingComments.length > 0) {
    const comment = state.pendingComments[0];
    if (!comment.sprite) break; // スプライトが出来るまで後ろも待つ (順番を保つ)
    comment.speedPerSec =
      (state.canvasCssWidth + comment.width) / settings.durationSec;
    const graceExpired = now - comment.queuedAt >= graceMillis;
    const laneIndex = chooseLane(
      laneLastComments,
      comment,
      settings.overflowMode === "overlap" && graceExpired,
    );
    if (laneIndex < 0) {
      if (settings.overflowMode !== "drop" || !graceExpired) break;
      // 「捨てる」: 待ち行列から外して間引く (上限あふれ時と同じ後始末)
      state.pendingComments.shift();
      releaseCommentAnimations(comment);
      continue;
    }
    comment.laneIndex = laneIndex;
    comment.positionX = state.canvasCssWidth;
    laneLastComments[laneIndex] = comment;
    state.activeComments.push(comment);
    state.pendingComments.shift();
  }
}

/**
 * コメントを出すレーンを選ぶ。置けない場合は -1。
 * - "top" モード: 上から順に探して最初に置けたレーン
 * - "spread" モード: 置けるレーンの中で、前のコメントの末尾が
 *   いちばん左にある (＝最も空いている) レーン。空レーンが最優先になる
 * - "sequential" モード: 前回置いたレーンの一つ下から順に探し、
 *   一番下の次は一番上へ戻る。置けないレーンは飛ばす
 * - allowOverlap が true のときは、置けるレーンが無くても
 *   末尾がいちばん左にあるレーンへ重ねて出す
 */
function chooseLane(laneLastComments, comment, allowOverlap) {
  const laneTail = (lastComment) =>
    lastComment ? lastComment.positionX + lastComment.width : -Infinity;
  const chooseSmallestTailLane = (onlyPlaceable) => {
    let chosenLane = -1;
    let smallestTail = Infinity;
    for (let laneIndex = 0; laneIndex < laneLastComments.length; laneIndex++) {
      const lastComment = laneLastComments[laneIndex];
      if (onlyPlaceable && !canPlaceInLane(lastComment, comment)) continue;
      const tail = laneTail(lastComment);
      if (tail < smallestTail) {
        smallestTail = tail;
        chosenLane = laneIndex;
      }
    }
    return chosenLane;
  };

  if (settings.laneMode === "spread") {
    const chosenLane = chooseSmallestTailLane(true);
    if (chosenLane >= 0 || !allowOverlap) return chosenLane;
  } else if (settings.laneMode === "sequential") {
    const laneCount = laneLastComments.length;
    if (laneCount === 0) return -1;
    const firstLaneIndex = state.sequentialNextLaneIndex % laneCount;
    for (let offset = 0; offset < laneCount; offset++) {
      const laneIndex = (firstLaneIndex + offset) % laneCount;
      if (canPlaceInLane(laneLastComments[laneIndex], comment)) {
        state.sequentialNextLaneIndex = (laneIndex + 1) % laneCount;
        return laneIndex;
      }
    }
    if (!allowOverlap) return -1;
  } else {
    for (let laneIndex = 0; laneIndex < laneLastComments.length; laneIndex++) {
      if (canPlaceInLane(laneLastComments[laneIndex], comment)) {
        return laneIndex;
      }
    }
    if (!allowOverlap) return -1;
  }
  // 「重ねて流す」: 衝突判定を無視して、最も進んでいるレーンを選ぶ
  const overlapLane = chooseSmallestTailLane(false);
  if (settings.laneMode === "sequential" && overlapLane >= 0) {
    state.sequentialNextLaneIndex =
      (overlapLane + 1) % laneLastComments.length;
  }
  return overlapLane;
}

/** 描画ループを開始する (既に回っていたら何もしない) */
function startDrawLoop() {
  if (state.animationFrameId !== 0) return;
  state.lastFrameTime = performance.now();
  const step = (nowMs) => {
    state.animationFrameId = requestAnimationFrame(step);
    drawFrame(nowMs);
  };
  state.animationFrameId = requestAnimationFrame(step);
}

/** 描画ループを止めて Canvas を消す */
function stopDrawLoop() {
  if (state.animationFrameId !== 0) {
    cancelAnimationFrame(state.animationFrameId);
    state.animationFrameId = 0;
  }
  if (state.canvasContext) {
    state.canvasContext.clearRect(
      0,
      0,
      state.canvasCssWidth,
      state.canvasCssHeight,
    );
  }
}

/** 1フレーム分の更新と描画 */
function drawFrame(nowMs) {
  const deltaSec = Math.min(0.1, (nowMs - state.lastFrameTime) / 1000);
  state.lastFrameTime = nowMs;

  // 流すものが無ければループを止める (Canvas 未設置でもここで止まる)
  if (state.activeComments.length === 0 && state.pendingComments.length === 0) {
    stopDrawLoop();
    return;
  }
  if (!state.canvas || !state.canvasContext) return;

  // スプライト未完成・作り直し対象を、1フレーム最大件数まで生成する
  let builtCount = 0;
  for (const comment of [...state.pendingComments, ...state.activeComments]) {
    if (builtCount >= SPRITES_PER_FRAME) break;
    if (comment.spriteDirty || !comment.sprite) {
      buildCommentSprite(comment);
      builtCount += 1;
    }
  }

  placePendingComments();

  // 移動と画面外の回収
  const remaining = [];
  for (const comment of state.activeComments) {
    comment.positionX -= comment.speedPerSec * deltaSec;
    if (comment.positionX + comment.width < 0) {
      releaseCommentAnimations(comment);
    } else {
      remaining.push(comment);
    }
  }
  state.activeComments = remaining;

  // 描画
  const context = state.canvasContext;
  context.clearRect(0, 0, state.canvasCssWidth, state.canvasCssHeight);
  context.globalAlpha = settings.opacity;
  const heightPerLane = laneHeightPx();
  const imageHeight = imageDisplayHeight();
  const imageTopOffset = (heightPerLane - imageHeight) / 2;
  for (const comment of state.activeComments) {
    if (!comment.sprite) continue;
    const drawY = settings.verticalMargin + comment.laneIndex * heightPerLane;
    const drawX = comment.positionX - comment.spritePadding;
    context.drawImage(
      comment.sprite,
      drawX,
      drawY,
      comment.sprite.width / state.canvasScale,
      comment.sprite.height / state.canvasScale,
    );
    // 動くスタンプの枠には、現在フレーム (無ければ読み込み中の静止画) を描く
    for (const part of comment.parts) {
      if (!part.animationEntry) continue;
      const imageTop = drawY + imageTopOffset;
      const drawX = comment.positionX + part.offsetX;
      const frame = currentAnimationFrame(part.animationEntry, nowMs);
      if (frame) {
        context.drawImage(frame, drawX, imageTop, part.width, imageHeight);
      } else {
        const stillEntry = getImageEntry(part.segment.src);
        if (stillEntry.loaded) {
          context.drawImage(
            stillEntry.image,
            drawX,
            imageTop,
            part.width,
            imageHeight,
          );
        }
      }
    }
  }
  context.globalAlpha = 1;

  // 流すものが無くなったらループを止める
  if (state.activeComments.length === 0 && state.pendingComments.length === 0) {
    stopDrawLoop();
  }
}

/** 表示中と待ち行列のコメントをすべて消す (設定適用時やリセット時) */
function clearAllComments() {
  for (const comment of [...state.activeComments, ...state.pendingComments]) {
    releaseCommentAnimations(comment);
  }
  state.activeComments = [];
  state.pendingComments = [];
  stopDrawLoop();
}

// ---------------------------------------------------------------------------
// Kick API / Pusher からの取り込み
//
// チャット欄の DOM は読まない。URL からチャンネル slug を取り、
// チャンネル情報 API で chatroomId を得て、Pusher の WebSocket で
// 新着コメント (ChatMessageEvent) を直接受ける。
// コメントには一意な ID があるので、重複判定は ID の集合だけで済む。
// ---------------------------------------------------------------------------

/** 接続先として認めない予約パス (チャンネル名ではないもの) */
const RESERVED_PATHS = new Set([
  "categories",
  "category",
  "following",
  "search",
  "settings",
  "video",
  "videos",
]);

/** Pusher の予備キーとクラスタ (realtime 窓口が使えないとき用) */
const FALLBACK_PUSHER_APP_KEY = "34bf7a0ff419a2a775b9";
const FALLBACK_PUSHER_CLUSTER = "us2";

/** 取り込み済みコメント ID の保持上限 */
const SEEN_MESSAGE_ID_LIMIT = 2000;

/** API 接続の状態 */
const apiState = {
  slug: null, // 現在接続しているチャンネル slug
  socket: null, // Pusher WebSocket
  reconnectTimerId: null,
  reconnectDelayMs: 1000,
  pingTimerId: null,
  seenMessageIds: new Set(),
  generation: 0, // チャンネル切り替えのたびに増やし、古い取得結果を捨てる
  archive: null, // アーカイブ再生中の状態 (下の startArchive を参照)
  archiveUuid: null, // 取得を試みたアーカイブ uuid (失敗時の再試行抑制)
  archiveRetryUuid: null, // 開始に失敗したアーカイブ uuid (再試行待ちの対象)
  archiveRetryAt: 0, // 上の uuid を再試行してよい時刻 (連打防止)
};

/**
 * 現在の URL からチャンネル slug を取り出す。
 * kick.com/<slug> 形式で、予約パスでなければ slug とみなす。
 *
 * @returns {string|null} slug。チャンネルページでなければ null
 */
function slugFromLocation() {
  const pathParts = location.pathname.split("/").filter((part) => part !== "");
  if (pathParts.length !== 1) return null;
  const slug = decodeURIComponent(pathParts[0]);
  if (!/^[A-Za-z0-9_-]+$/.test(slug)) return null;
  if (RESERVED_PATHS.has(slug.toLowerCase())) return null;
  return slug;
}

/**
 * コメント本文をセグメント列へ分解する。
 * エモートは [emote:数字ID:名前] トークンで届くので画像セグメントにする。
 *
 * @param {string} content コメント本文
 * @returns {Array<object>} セグメント列
 */
function segmentsFromContent(content) {
  const segments = [];
  const emotePattern = /\[emote:(\d+):([^\]]+)\]/g;
  let lastIndex = 0;
  let match;
  while ((match = emotePattern.exec(content)) !== null) {
    if (match.index > lastIndex) {
      segments.push({
        type: "text",
        text: content.slice(lastIndex, match.index),
      });
    }
    segments.push({
      type: "image",
      src: `https://files.kick.com/emotes/${match[1]}/fullsize`,
      name: match[2],
    });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < content.length) {
    segments.push({ type: "text", text: content.slice(lastIndex) });
  }
  return segments;
}

/**
 * 受信したコメント1件を流す。ID が既出なら捨てる。
 *
 * @param {{id: string, content: string}} message コメント
 */
function ingestApiMessage(message) {
  if (!message || typeof message.content !== "string") return;
  if (message.id) {
    if (apiState.seenMessageIds.has(message.id)) return;
    apiState.seenMessageIds.add(message.id);
    if (apiState.seenMessageIds.size > SEEN_MESSAGE_ID_LIMIT) {
      // Set は挿入順に辿れるので、先頭 (最古) を捨てる。
      apiState.seenMessageIds.delete(apiState.seenMessageIds.values().next().value);
    }
  }
  const segments = segmentsFromContent(message.content);
  if (segments.length === 0) return;
  state.pendingComments.push(createComment(segments));
  if (state.pendingComments.length > PENDING_LIMIT) {
    const dropped = state.pendingComments.shift();
    releaseCommentAnimations(dropped);
  }
  startDrawLoop();
}


/**
 * 現在の URL からアーカイブ動画の情報を取り出す。
 * kick.com/<slug>/videos/<uuid> 形式。
 *
 * @returns {{slug: string, uuid: string}|null}
 */
function archiveFromLocation() {
  const pathParts = location.pathname.split("/").filter((part) => part !== "");
  if (pathParts.length !== 3 || pathParts[1] !== "videos") return null;
  const slug = decodeURIComponent(pathParts[0]);
  const uuid = pathParts[2];
  if (!/^[A-Za-z0-9_-]+$/.test(slug)) return null;
  if (!/^[0-9a-fA-F-]{36}$/.test(uuid)) return null;
  return { slug, uuid };
}

/**
 * アーカイブのコメントを再生位置に合わせて流す。
 * Kick は時刻指定で過去コメントを引ける (messages?start_time=...) ので、
 * 動画の開始時刻＋再生位置の時刻で少し先まで取得しておき、
 * 再生位置に到達したものから流す。シークしたら取り直す。
 *
 * @param {string} slug チャンネル slug
 * @param {string} uuid 動画 uuid
 * @param {number} generation 接続開始時の世代番号
 */
async function startArchive(slug, uuid, generation) {
  // タイムアウトが無いと、応答が返らないときに開始処理が止まったまま
  // リロードまでコメントが流れない状態になる。
  const channelResponse = await fetch(
    `https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`,
    {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(10000),
    },
  );
  if (!channelResponse.ok) throw new Error(`HTTP ${channelResponse.status}`);
  const channelJson = await channelResponse.json();
  if (generation !== apiState.generation) return;
  if (!channelJson.id) throw new Error("チャンネルIDが取得できない");

  // 動画の開始時刻は動画一覧から uuid で引く (直近25件まで)。
  const videosResponse = await fetch(
    `https://kick.com/api/v2/channels/${encodeURIComponent(slug)}/videos`,
    {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(10000),
    },
  );
  if (!videosResponse.ok) throw new Error(`HTTP ${videosResponse.status}`);
  const videosJson = await videosResponse.json();
  if (generation !== apiState.generation) return;
  const videoEntry = (Array.isArray(videosJson) ? videosJson : []).find(
    (entry) => entry?.video?.uuid === uuid,
  );
  if (!videoEntry?.start_time) {
    console.warn("[KickScrollApi] アーカイブの開始時刻が見つからない:", uuid);
    return;
  }
  // start_time はタイムゾーンなし表記だが UTC。
  const startEpochMs = Date.parse(
    `${String(videoEntry.start_time).replace(" ", "T")}Z`,
  );
  if (!Number.isFinite(startEpochMs)) {
    console.warn(
      "[KickScrollApi] アーカイブの開始時刻を解釈できない:",
      videoEntry.start_time,
    );
    return;
  }

  const archive = {
    uuid,
    channelId: channelJson.id,
    startEpochMs,
    buffer: [], // {offsetSeconds, message} の列 (時刻順)
    history: [], // 表示済みコメント (後方シークで再利用する)
    // 途中から開いた場合は現在の再生位置から取得を始める。
    fetchedFromOffset: state.videoElement?.currentTime ?? 0,
    fetchedUntilOffset: state.videoElement?.currentTime ?? 0,
    lastCurrentTime: state.videoElement?.currentTime ?? null,
    fetching: false,
    // 取得範囲を取り直すたびに増やす。シーク前に投げた取得の応答が
    // 遅れて返ってきても、取得済み範囲の計算へ混ぜないための世代。
    fetchEpoch: 0,
    timerId: null,
    offsetCounts: new Map(), // 同じ秒のコメント数 (表示タイミング分散用)
    nextFetchAt: 0, // 取得失敗時の再試行時刻 (連打防止)
  };
  apiState.archive = archive;
  archive.timerId = setInterval(() => {
    tickArchive(archive, generation);
  }, 500);
}

/**
 * アーカイブ再生の定期処理。先読みと、再生位置に来たコメントの表示。
 *
 * @param {object} archive アーカイブ状態
 * @param {number} generation 世代番号
 */
function tickArchive(archive, generation) {
  if (generation !== apiState.generation) return;
  const video = state.videoElement;
  if (!video || !Number.isFinite(video.currentTime)) return;
  const currentTime = video.currentTime;

  // シーク (再生位置の跳び) を検出したらバッファを取り直す。
  if (
    archive.lastCurrentTime !== null &&
    Math.abs(currentTime - archive.lastCurrentTime) > 3
  ) {
    // シーク先が取得済み範囲内ならバッファを捨てずに再利用する。
    // 範囲外なら、未来ぶんのバッファは残しつつシーク先から取得し直す。
    archive.buffer = [...archive.history, ...archive.buffer]
      .filter((entry) => entry.displayOffsetSeconds >= currentTime - 2)
      .sort((a, b) => a.displayOffsetSeconds - b.displayOffsetSeconds);
    if (
      currentTime < archive.fetchedFromOffset - 2 ||
      currentTime > archive.fetchedUntilOffset
    ) {
      archive.fetchedFromOffset = currentTime;
      archive.fetchedUntilOffset = currentTime;
      // シーク前に投げた取得の応答を捨てる。捨てないと、古い応答が
      // 取得済み範囲をシーク先より先へ進めてしまい、シーク先付近の
      // コメントが未取得のまま空白になってしばらく流れない。
      archive.fetchEpoch += 1;
      archive.nextFetchAt = 0;
    }
    archive.history = [];
    apiState.seenMessageIds.clear();
  }

  // 取得位置が再生位置より大きく遅れていたら、現在位置へ跳ばして
  // 自己回復する。開始時に動画要素を掴めていないと取得位置が0秒付近に
  // 残り、シークの跳びも検出できず、古いコメントを捨て続けながら
  // エラー無しで流れない状態になるため。遅れた分は表示対象外
  // (10秒より古いものは捨てる) なので、跳ばしても失うものはない。
  if (archive.fetchedUntilOffset < currentTime - 30) {
    console.warn("[KickScrollApi] アーカイブ取得位置を現在位置へ合わせ直した:", {
      currentTime,
      fetchedFromOffset: archive.fetchedFromOffset,
      fetchedUntilOffset: archive.fetchedUntilOffset,
    });
    archive.buffer = [];
    archive.history = [];
    archive.fetchedFromOffset = currentTime;
    archive.fetchedUntilOffset = currentTime;
    archive.fetchEpoch += 1;
    archive.nextFetchAt = 0;
    apiState.seenMessageIds.clear();
  }
  archive.lastCurrentTime = currentTime;

  fetchArchiveAhead(archive, generation, currentTime);

  // 再生位置に到達したコメントを流す。古すぎるものは捨てる。
  while (archive.buffer.length > 0) {
    const head = archive.buffer[0];
    if (head.displayOffsetSeconds > currentTime + 0.2) break;
    archive.buffer.shift();
    archive.history.push(head);
    if (archive.history.length > 5000) archive.history.shift();
    if (head.offsetSeconds >= currentTime - 10) {
      ingestApiMessage(head.message);
    }
  }
}

/**
 * 再生位置の少し先までのコメントを取得してバッファへ入れる。
 * 1回の取得で返るのは数秒ぶんなので、足りるまで繰り返す。
 *
 * @param {object} archive アーカイブ状態
 * @param {number} generation 世代番号
 * @param {number} currentTime 現在の再生位置 (秒)
 */
async function fetchArchiveAhead(archive, generation, currentTime) {
  if (archive.fetching) return;
  if (Date.now() < archive.nextFetchAt) return;
  if (archive.fetchedUntilOffset >= currentTime + 90) return;
  archive.fetching = true;
  const fetchEpoch = archive.fetchEpoch;
  try {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (generation !== apiState.generation) return;
      if (fetchEpoch !== archive.fetchEpoch) return;
      if (archive.fetchedUntilOffset >= currentTime + 90) break;
      const startTimeIso = new Date(
        archive.startEpochMs + archive.fetchedUntilOffset * 1000,
      ).toISOString();
      const response = await fetch(
        `https://kick.com/api/v2/channels/${archive.channelId}/messages` +
          `?start_time=${encodeURIComponent(startTimeIso)}`,
        {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(10000),
        },
      );
      // シークで取得範囲を取り直していたら、この応答は捨てる。
      if (fetchEpoch !== archive.fetchEpoch) return;
      if (!response.ok) {
        console.warn("[KickScrollApi] アーカイブ取得失敗: HTTP", response.status);
        archive.nextFetchAt = Date.now() + 5000;
        break;
      }
      const responseJson = await response.json();
      if (generation !== apiState.generation) return;
      if (fetchEpoch !== archive.fetchEpoch) return;
      const messages = responseJson?.data?.messages ?? [];
      let lastOffset = null;
      for (const message of messages) {
        const offsetSeconds =
          (Date.parse(message.created_at) - archive.startEpochMs) / 1000;
        if (!Number.isFinite(offsetSeconds)) continue;
        lastOffset = offsetSeconds;
        if (offsetSeconds >= archive.fetchedUntilOffset - 1) {
          // 時刻は秒単位でしか分からないので、同じ秒のコメントは
          // 1秒の中へ少しずつずらして流す (一斉に流れるのを防ぐ)。
          const sameSecondCount = archive.offsetCounts.get(offsetSeconds) ?? 0;
          archive.offsetCounts.set(offsetSeconds, sameSecondCount + 1);
          const displayOffsetSeconds =
            offsetSeconds + Math.min(sameSecondCount * 0.15, 0.9);
          archive.buffer.push({ offsetSeconds, displayOffsetSeconds, message });
        }
      }
      archive.buffer.sort((a, b) => a.displayOffsetSeconds - b.displayOffsetSeconds);
      if (lastOffset === null || lastOffset < archive.fetchedUntilOffset + 4.5) {
        // 数秒ぶんの窓を取り切ったので、窓ぶん進める。
        archive.fetchedUntilOffset += 5;
      } else if (lastOffset > archive.fetchedUntilOffset) {
        archive.fetchedUntilOffset = lastOffset;
      } else {
        archive.fetchedUntilOffset += 1;
      }
      // 直近25秒ぶん確保できたら、残りの先読みは間隔を空けて行う。
      if (archive.fetchedUntilOffset >= currentTime + 25) {
        archive.nextFetchAt = Date.now() + 800;
        break;
      }
    }
  } catch (error) {
    // シーク前の取得の失敗で、シーク先の取得まで遅らせない。
    if (fetchEpoch !== archive.fetchEpoch) return;
    console.warn("[KickScrollApi] アーカイブ取得失敗:", error);
    archive.nextFetchAt = Date.now() + 5000;
  } finally {
    archive.fetching = false;
  }
}

/**
 * Pusher の接続情報 (キーとクラスタ) を realtime 窓口へ問い合わせる。
 * 失敗したら予備キーを使う。
 *
 * @param {number} channelId チャンネルID
 * @returns {Promise<{appKey: string, cluster: string}>}
 */
async function fetchPusherConnection(channelId) {
  try {
    const response = await fetch(
      `https://web.kick.com/api/v1/realtime/channels/${channelId}/chat/connection`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client: { id: `kick-scroll-api-${Date.now()}`, type: "web" },
          capabilities: { accepted_providers: [{ provider: "pusher" }] },
        }),
      },
    );
    if (response.ok) {
      const responseJson = await response.json();
      const connections = responseJson?.data?.connections ?? [];
      const pusherConnection = connections.find(
        (connection) => connection.provider === "pusher",
      );
      const credentials = pusherConnection?.credentials;
      if (credentials?.app_key && credentials?.cluster) {
        return { appKey: credentials.app_key, cluster: credentials.cluster };
      }
    }
  } catch {
    // 予備キーへ落とす。
  }
  return { appKey: FALLBACK_PUSHER_APP_KEY, cluster: FALLBACK_PUSHER_CLUSTER };
}

/**
 * Pusher へ接続してチャットルームを購読する。
 * 切れたら指数バックオフで再接続する (上限30秒)。
 *
 * @param {number} channelId チャンネルID
 * @param {number} chatroomId チャットルームID
 * @param {number} generation 接続開始時の世代番号
 */
async function connectChatSocket(channelId, chatroomId, generation) {
  const { appKey, cluster } = await fetchPusherConnection(channelId);
  if (generation !== apiState.generation) return;

  const socket = new WebSocket(
    `wss://ws-${cluster}.pusher.com/app/${appKey}` +
      "?protocol=7&client=js&version=8.4.0&flash=false",
  );
  apiState.socket = socket;

  socket.onopen = () => {
    socket.send(
      JSON.stringify({
        event: "pusher:subscribe",
        data: { channel: `chatrooms.${chatroomId}.v2`, auth: "" },
      }),
    );
    apiState.reconnectDelayMs = 1000;
    if (apiState.pingTimerId !== null) clearInterval(apiState.pingTimerId);
    apiState.pingTimerId = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ event: "pusher:ping", data: {} }));
      }
    }, 30000);
  };

  socket.onmessage = (event) => {
    let pusherMessage = null;
    try {
      pusherMessage = JSON.parse(event.data);
    } catch {
      return;
    }
    if (pusherMessage.event === "pusher:ping") {
      socket.send(JSON.stringify({ event: "pusher:pong", data: {} }));
      return;
    }
    if (pusherMessage.event !== "App\\Events\\ChatMessageEvent") return;
    let eventData = null;
    try {
      eventData =
        typeof pusherMessage.data === "string"
          ? JSON.parse(pusherMessage.data)
          : pusherMessage.data;
    } catch {
      return;
    }
    ingestApiMessage(eventData);
  };

  socket.onclose = () => {
    if (apiState.pingTimerId !== null) {
      clearInterval(apiState.pingTimerId);
      apiState.pingTimerId = null;
    }
    if (generation !== apiState.generation) return;
    apiState.reconnectTimerId = setTimeout(() => {
      connectChatSocket(channelId, chatroomId, generation);
    }, apiState.reconnectDelayMs);
    apiState.reconnectDelayMs = Math.min(apiState.reconnectDelayMs * 2, 30000);
  };

  socket.onerror = () => {
    socket.close();
  };
}

/**
 * API 接続を止める (チャンネル切り替え・離脱時)。
 */
function disconnectApi() {
  apiState.generation += 1;
  apiState.slug = null;
  if (apiState.reconnectTimerId !== null) {
    clearTimeout(apiState.reconnectTimerId);
    apiState.reconnectTimerId = null;
  }
  if (apiState.pingTimerId !== null) {
    clearInterval(apiState.pingTimerId);
    apiState.pingTimerId = null;
  }
  if (apiState.socket) {
    apiState.socket.onclose = null;
    apiState.socket.close();
    apiState.socket = null;
  }
  if (apiState.archive?.timerId != null) {
    clearInterval(apiState.archive.timerId);
  }
  apiState.archive = null;
  apiState.archiveUuid = null;
  apiState.seenMessageIds.clear();
}

/**
 * 現在の URL のチャンネルへ API 接続する。
 * 既に同じ slug へ接続中なら何もしない。
 */
async function ensureApiConnection() {
  const archive = archiveFromLocation();
  if (archive) {
    if (apiState.archiveUuid === archive.uuid) return;
    // 開始に失敗した直後は少し待ってから再試行する (連打防止)。
    if (
      apiState.archiveRetryUuid === archive.uuid &&
      Date.now() < apiState.archiveRetryAt
    ) {
      return;
    }
    disconnectApi();
    apiState.archiveUuid = archive.uuid;
    apiState.slug = archive.slug;
    const generation = apiState.generation;
    try {
      await startArchive(archive.slug, archive.uuid, generation);
      if (generation !== apiState.generation) return;
      if (apiState.archive) {
        apiState.archiveRetryUuid = null;
        apiState.archiveRetryAt = 0;
      } else {
        // 開始時刻が見つからない等で開始できなかった。archiveUuid を
        // 残すとリロードまで二度と試みないので、待って再試行できる
        // ように戻す (配信終了直後で一覧に載っていない場合にも効く)。
        apiState.slug = null;
        apiState.archiveUuid = null;
        apiState.archiveRetryUuid = archive.uuid;
        apiState.archiveRetryAt = Date.now() + 30000;
      }
    } catch (error) {
      console.warn("[KickScrollApi] アーカイブ情報の取得に失敗:", error);
      if (generation === apiState.generation) {
        apiState.slug = null;
        apiState.archiveUuid = null;
        apiState.archiveRetryUuid = archive.uuid;
        apiState.archiveRetryAt = Date.now() + 5000;
      }
    }
    return;
  }
  const slug = slugFromLocation();
  if (slug === apiState.slug && !apiState.archive) return;
  disconnectApi();
  if (!slug) return;
  apiState.slug = slug;
  const generation = apiState.generation;
  try {
    const response = await fetch(
      `https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`,
      { headers: { Accept: "application/json" } },
    );
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const channelJson = await response.json();
    if (generation !== apiState.generation) return;
    const channelId = channelJson.id;
    const chatroomId = channelJson.chatroom?.id;
    if (!channelId || !chatroomId) return;
    await connectChatSocket(channelId, chatroomId, generation);
  } catch (error) {
    console.warn("[KickScrollApi] チャンネル情報の取得に失敗:", error);
    // 次のウォッチドッグで再試行できるよう slug を戻す。
    if (generation === apiState.generation) {
      apiState.slug = null;
    }
  }
}

// ---------------------------------------------------------------------------
// プレイヤーと Canvas の管理
// ---------------------------------------------------------------------------

/**
 * 動画要素が実際に見える状態かどうかを判定する。
 * Kick のプレイヤーには、透明なオーバーレイ層 (opacity: 0) の中にも
 * 動画要素が置かれている。ウィンドウ幅によってはそちらが本命より
 * 大きくなるため、面積だけで選ぶと透明な層に Canvas を付けてしまい、
 * コメントが描かれていても見えなくなる (2026-12-18 実測)。
 * 祖先までたどって、非表示・透明な層の中の動画を除外する。
 */
function isVideoVisible(videoElement) {
  let element = videoElement;
  while (element && element !== document.body) {
    const style = getComputedStyle(element);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      Number.parseFloat(style.opacity) === 0
    ) {
      return false;
    }
    element = element.parentElement;
  }
  return true;
}

/**
 * メインの動画要素を探す。
 * ページには小さいプレビュー動画や透明オーバーレイ内の動画も混ざるので、
 * 見えている動画だけを候補にし、本命の id (video-player) を優先する。
 * id が無い場合は、映像データを持っている (readyState >= 2) ものを優先し、
 * その中で表示面積が最大のものを本命とする。
 */
function findMainVideo() {
  const candidates = [];
  for (const video of document.querySelectorAll("video")) {
    if (video.clientWidth < 200) continue;
    if (!isVideoVisible(video)) continue;
    candidates.push(video);
  }
  if (candidates.length === 0) return null;

  const byAreaDescending = (first, second) =>
    second.clientWidth * second.clientHeight -
    first.clientWidth * first.clientHeight;

  const namedPlayer = candidates
    .filter((video) => video.id === "video-player")
    .sort(byAreaDescending);
  if (namedPlayer.length > 0) return namedPlayer[0];

  const withVideoData = candidates
    .filter((video) => video.readyState >= 2)
    .sort(byAreaDescending);
  if (withVideoData.length > 0) return withVideoData[0];

  return candidates.sort(byAreaDescending)[0];
}

/** Canvas を動画の親要素へ差し込み、動画の表示位置にぴったり重ねる */
function attachCanvasToVideo(video) {
  const parent = video.parentElement;
  if (!parent) return;
  if (!state.canvas) {
    state.canvas = document.createElement("canvas");
    state.canvasContext = state.canvas.getContext("2d");
    state.canvas.style.position = "absolute";
    state.canvas.style.pointerEvents = "none";
    state.canvas.style.zIndex = "5";
  }
  if (state.canvas.parentElement !== parent) {
    parent.appendChild(state.canvas);
  }
  state.videoElement = video;
  syncCanvasGeometry();
  watchVideoResize(video);
}

/** 動画要素の大きさ変化を ResizeObserver で追う */
function watchVideoResize(video) {
  if (state.resizeObserver && state.resizeObservedVideo === video) return;
  state.resizeObserver?.disconnect();
  state.resizeObserver = new ResizeObserver(() => syncCanvasGeometry());
  state.resizeObservedVideo = video;
  state.resizeObserver.observe(video);
}

/**
 * Canvas の位置・大きさを動画に合わせ、バッキングストアを再計算する。
 * 内部幅は設定の上限 (0 = 無制限) と devicePixelRatio で決める。
 */
function syncCanvasGeometry() {
  const video = state.videoElement;
  if (!video || !state.canvas) return;
  const cssWidth = video.clientWidth;
  const cssHeight = video.clientHeight;
  if (cssWidth <= 0 || cssHeight <= 0) return;

  let scale = window.devicePixelRatio || 1;
  if (settings.canvasMaxWidth > 0) {
    const maxScale = settings.canvasMaxWidth / cssWidth;
    scale = Math.min(scale, Math.max(0.1, maxScale));
  }
  const backingWidth = Math.max(1, Math.round(cssWidth * scale));
  const backingHeight = Math.max(1, Math.round(cssHeight * scale));
  const left = `${video.offsetLeft}px`;
  const top = `${video.offsetTop}px`;
  const width = `${cssWidth}px`;
  const height = `${cssHeight}px`;
  const geometryUnchanged =
    state.canvasCssWidth === cssWidth &&
    state.canvasCssHeight === cssHeight &&
    state.canvas.width === backingWidth &&
    state.canvas.height === backingHeight &&
    state.canvas.style.left === left &&
    state.canvas.style.top === top &&
    state.canvas.style.width === width &&
    state.canvas.style.height === height;
  if (geometryUnchanged) return;

  state.canvas.style.left = left;
  state.canvas.style.top = top;
  state.canvas.style.width = width;
  state.canvas.style.height = height;

  const sizeChanged =
    state.canvas.width !== backingWidth ||
    state.canvas.height !== backingHeight;
  state.canvasCssWidth = cssWidth;
  state.canvasCssHeight = cssHeight;
  state.canvasScale = backingWidth / cssWidth;
  if (sizeChanged) {
    state.canvas.width = backingWidth;
    state.canvas.height = backingHeight;
    // スプライトは解像度依存なので作り直す
    for (const comment of [...state.pendingComments, ...state.activeComments]) {
      comment.spriteDirty = true;
    }
  }
  state.canvasContext.setTransform(
    state.canvasScale,
    0,
    0,
    state.canvasScale,
    0,
    0,
  );
}

/** プレイヤーが見つからなければ探し、Canvas が外れていれば付け直す */
function ensureOverlay() {
  const video = findMainVideo();
  if (!video) return;
  if (video !== state.videoElement || !state.canvas?.isConnected) {
    attachCanvasToVideo(video);
  } else {
    syncCanvasGeometry();
  }
}

// ---------------------------------------------------------------------------
// ウォッチドッグ (SPA 遷移と DOM の作り直しへの追随)
// ---------------------------------------------------------------------------

/**
 * 1秒ごとにページの状態を確認する。
 * - URL が変わっていたら (SPA 遷移) Canvas を新しいページに合わせる
 * - プレイヤーが作り直されていたら付け直す
 * - URL のチャンネルへ API 接続する (切り替わったら接続し直す)
 */
function runWatchdog() {
  if (location.href !== state.currentUrl) {
    state.currentUrl = location.href;
    clearAllComments();
    state.videoElement = null;
  }
  ensureOverlay();
  ensureApiConnection();
}

// ---------------------------------------------------------------------------
// 設定パネル
// ---------------------------------------------------------------------------

/** 設定パネルの項目定義 (表示順 = この並び) */
const SETTING_FIELDS = [
  { key: "fontSize", label: "フォントサイズ", type: "number", step: "1" },
  { key: "fontFamily", label: "フォント名", type: "text" },
  { key: "opacity", label: "透過度 (0〜1)", type: "number", step: "0.05" },
  { key: "durationSec", label: "横切る時間 (秒)", type: "number", step: "0.1" },
  { key: "outlineWidth", label: "縁取りの太さ", type: "number", step: "0.5" },
  { key: "textColor", label: "文字色", type: "text" },
  { key: "outlineColor", label: "縁取り色", type: "text" },
  {
    key: "imageScale",
    label: "画像の大きさ (倍率)",
    type: "number",
    step: "0.1",
  },
  {
    key: "canvasMaxWidth",
    label: "Canvas最大幅 (0=無制限)",
    type: "number",
    step: "50",
  },
  { key: "laneCount", label: "レーン数 (空欄=自動)", type: "text" },
  { key: "verticalMargin", label: "上下マージン (px)", type: "number", step: "1" },
  {
    key: "laneMode",
    label: "レーン配置モード",
    type: "select",
    options: [
      { value: "top", label: "上から優先" },
      { value: "spread", label: "均等にばらける" },
      { value: "sequential", label: "上から順番" },
    ],
  },
  {
    key: "overflowMode",
    label: "レーンが埋まっているとき",
    type: "select",
    options: [
      { value: "wait", label: "空くまで待つ" },
      { value: "overlap", label: "重ねて流す" },
      { value: "drop", label: "捨てる" },
    ],
  },
  {
    key: "overflowGraceSec",
    label: "捨てる／重ねるまでの猶予 (秒)",
    type: "number",
    step: "0.5",
  },
  { key: "showImages", label: "画像 (エモート) を表示", type: "checkbox" },
  { key: "animateStamps", label: "動くスタンプを動かす", type: "checkbox" },
];

let settingsPanel = null;
const settingsInputs = new Map();

/** 設定パネルを組み立てる (開閉は表示切り替えで使い回す) */
function buildSettingsPanel() {
  settingsInputs.clear();
  const panel = document.createElement("div");
  panel.style.cssText = [
    "position:fixed",
    "top:64px",
    "right:16px",
    "z-index:2147483647",
    "background:#1f2428",
    "color:#e8ecef",
    "border:1px solid #3a4249",
    "border-radius:10px",
    "padding:14px 16px",
    "font:13px/1.5 sans-serif",
    "width:300px",
    "box-shadow:0 8px 28px rgba(0,0,0,0.5)",
  ].join(";");

  const title = document.createElement("div");
  title.textContent = "コメントスクロール設定（新規版）";
  title.style.cssText = "font-weight:bold;margin-bottom:10px;font-size:14px";
  panel.appendChild(title);

  for (const field of SETTING_FIELDS) {
    const row = document.createElement("label");
    row.style.cssText =
      "display:flex;align-items:center;justify-content:space-between;gap:10px;margin:6px 0";
    const caption = document.createElement("span");
    caption.textContent = field.label;
    row.appendChild(caption);
    let input;
    if (field.type === "select") {
      input = document.createElement("select");
      for (const option of field.options) {
        const optionElement = document.createElement("option");
        optionElement.value = option.value;
        optionElement.textContent = option.label;
        input.appendChild(optionElement);
      }
    } else {
      input = document.createElement("input");
      input.type = field.type;
      if (field.step) input.step = field.step;
    }
    if (field.type !== "checkbox") {
      input.style.cssText =
        "width:110px;background:#12161a;color:#e8ecef;border:1px solid #3a4249;border-radius:6px;padding:4px 6px;text-align:right";
    }
    row.appendChild(input);
    settingsInputs.set(field.key, input);
    panel.appendChild(row);
  }

  const buttonRow = document.createElement("div");
  buttonRow.style.cssText =
    "display:flex;gap:8px;justify-content:flex-end;margin-top:12px";
  const makeButton = (label, onClick) => {
    const button = document.createElement("button");
    button.textContent = label;
    button.style.cssText =
      "background:#2c343b;color:#e8ecef;border:1px solid #3a4249;border-radius:6px;padding:5px 10px;cursor:pointer";
    button.addEventListener("click", onClick);
    buttonRow.appendChild(button);
  };
  makeButton("初期値に戻す", () => fillSettingsForm(DEFAULT_SETTINGS));
  makeButton("閉じる", () => toggleSettingsPanel(false));
  makeButton("保存して適用", () => {
    readSettingsForm();
    saveSettings();
    applySettings();
    toggleSettingsPanel(false);
  });
  panel.appendChild(buttonRow);

  const note = document.createElement("div");
  note.textContent =
    "Alt+Shift+K でも開閉できます。適用すると表示中のコメントは消えます。";
  note.style.cssText = "margin-top:8px;font-size:11px;color:#9aa7b1";
  panel.appendChild(note);

  panel.style.display = "none";
  document.body.appendChild(panel);
  return panel;
}

/** フォームへ設定値を流し込む */
function fillSettingsForm(source) {
  for (const field of SETTING_FIELDS) {
    const input = settingsInputs.get(field.key);
    if (!input) continue;
    if (field.type === "checkbox") input.checked = Boolean(source[field.key]);
    else input.value = String(source[field.key]);
  }
}

/** フォームの値を設定へ読み取る (数値項目は変換できない値を初期値で置き換える) */
function readSettingsForm() {
  for (const field of SETTING_FIELDS) {
    const input = settingsInputs.get(field.key);
    if (!input) continue;
    if (field.type === "checkbox") {
      settings[field.key] = input.checked;
    } else if (field.type === "select") {
      settings[field.key] = input.value;
    } else if (field.type === "number") {
      const value = Number.parseFloat(input.value);
      settings[field.key] = Number.isFinite(value)
        ? value
        : DEFAULT_SETTINGS[field.key];
    } else {
      settings[field.key] = input.value;
    }
  }
  normalizeSettings();
}

/** 設定を画面へ反映する (表示中のコメントは作り直しになるので消す) */
function applySettings() {
  state.sequentialNextLaneIndex = 0;
  clearAllComments();
  textWidthCache.clear();
  syncCanvasGeometry();
}

/** 設定パネルの開閉。引数なしならトグル */
function toggleSettingsPanel(forceState) {
  if (!settingsPanel?.isConnected) settingsPanel = buildSettingsPanel();
  const willShow =
    forceState !== undefined
      ? forceState
      : settingsPanel.style.display === "none";
  if (willShow) fillSettingsForm(settings);
  settingsPanel.style.display = willShow ? "block" : "none";
}

// ---------------------------------------------------------------------------
// 起動
// ---------------------------------------------------------------------------

loadSettings();

GM_registerMenuCommand("コメントスクロール設定を開く", () =>
  toggleSettingsPanel(true),
);
GM_registerMenuCommand("コメント表示をリセット", () => clearAllComments());

document.addEventListener("keydown", (event) => {
  if (event.altKey && event.shiftKey && event.code === "KeyK") {
    event.preventDefault();
    toggleSettingsPanel();
  }
});

ensureOverlay();
ensureApiConnection();
setInterval(runWatchdog, 1000);
