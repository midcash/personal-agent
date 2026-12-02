export type PetMood = 'idle' | 'thinking' | 'alert' | 'happy' | 'sleeping';

export interface PetCatController {
  setMood(mood: PetMood): void;
  getMood(): PetMood;
  triggerPurr(): void;
  destroy(): void;
}

const GRID = 32;
const SCALE = 4; // 32 * 4 = 128px crisp integer scaling

const PALETTE: Record<string, string> = {
  o: '#3D2B1F', // deep warm cocoa outline
  w: '#FFF8EE', // cream-white body
  s: '#EFE1CC', // soft cream shadow
  g: '#F2994A', // warm ginger patch
  d: '#D9772B', // deep ginger tabby stripe
  p: '#F6A6B2', // soft pink inner ears / nose / blush
  e: '#2B1D14', // bright dark eyes
  h: '#FFFFFF', // specular highlight
  m: '#7A5642', // warm cocoa whisker
  c: '#4E9A74', // cozy sage collar
  b: '#F7D154', // tiny gold bell
  a: '#D95B43', // terracotta alert accent
  u: '#FFFDF9', // warm card cream
  r: '#F06A7E', // happy coral-pink heart
  z: '#6E5546', // sleeping Zzz dark
  q: '#A58B7A', // sleeping Zzz light
};

// Base sitting body (rows 21..29, 32 cols, centered at col 15)
const BODY_ROWS: readonly string[] = [
  '........oooccccbccccooo.........', // r21: sage collar + gold bell (center 15)
  '.......oggdwwwwwwwwwdggo........', // r22
  '......ogggwwwwwwwwwwwgggo.......', // r23
  '......ogggwwwwwwwwwwwgggo.......', // r24
  '......ogggwwwwwwwwwwwgggo.......', // r25
  '......osggwwwwwwwwwwwggso.......', // r26
  '......ossswwwwwwwwwwwssso.......', // r27
  '.......osowwwosssowwwoso........', // r28: left paw 10..12, right paw 18..20
  '........ooooooooooooooo.........', // r29
];

// Base chibi head (rows 11..20, 32 cols, centered at col 15)
// Ears and eye expressions are layered cleanly on top.
const HEAD_ROWS: readonly string[] = [
  '......ooooooooooooooooooo.......', // r11: crown outline (ears merge smoothly)
  '......oggggdgggdgggdggggo.......', // r12: tabby M forehead stripes
  '.....ogggggdgggdgggdgggggo......', // r13: warm ginger cap
  '.....oggggwwwwwwwwwwwggggo......', // r14: cream face blaze
  '.....oggwwwwwwwwwwwwwwwggo......', // r15: eye band top
  '....moggwwwwwwwwwwwwwwwggom.....', // r16: eye band bottom + whiskers
  '.....ogwppwwwwwpwwwwwppwgo......', // r17: rosy cheeks + pink nose
  '....mowwwwwwwowowowwwwwwwom.....', // r18: cute cat 'w' mouth top + whiskers
  '......oswwwwwwowowwwwwwso.......', // r19: cute cat 'w' mouth bottom
  '.......ooooooooooooooooo........', // r20: round chin
];

// Normal ears (rows 8..11)
const EARS_NORMAL: readonly string[] = [
  '........oo...........oo.........', // r8
  '.......odgo.........ogdo........', // r9
  '......ogppgo.......ogppgo.......', // r10
  '......ogpggo.......oggpgo.......', // r11 (blends seamlessly into crown)
];

// Perked alert ears (rows 7..11, 1px taller & alert)
const EARS_PERKED: readonly string[] = [
  '........oo...........oo.........', // r7
  '.......odgo.........ogdo........', // r8
  '......ogppgo.......ogppgo.......', // r9
  '......ogppgo.......ogppgo.......', // r10
  '......ogpggo.......oggpgo.......', // r11
];

// Right-ear subtle twitch (rows 8..11)
const EARS_TWITCH: readonly string[] = [
  '........oo......................', // r8
  '.......odgo..........ooo........', // r9
  '......ogppgo........ogpdo.......', // r10
  '......ogpggo.......oggpgo.......', // r11
];

// Tail frames (rows 21..28, cols 23..30)
const TAIL_REST: readonly string[] = [
  '...........................oo...', // r21
  '..........................ogwo..', // r22
  '..........................oggo..', // r23
  '.........................oggo...', // r24
  '.........................ogdo...', // r25
  '........................oggo....', // r26
  '.......................oogo.....', // r27
  '.......................ooo......', // r28
];

const TAIL_SWAY_OUT: readonly string[] = [
  '............................oo..', // r21
  '...........................ogwo.', // r22
  '...........................oggo.', // r23
  '..........................oggo..', // r24
  '.........................ogdo...', // r25
  '........................oggo....', // r26
  '.......................oogo.....', // r27
  '.......................ooo......', // r28
];

const TAIL_SWAY_IN: readonly string[] = [
  '..........................oo....', // r21
  '.........................ogwo...', // r22
  '.........................oggo...', // r23
  '.........................ogdo...', // r24
  '........................oggo....', // r25
  '........................oggo....', // r26
  '.......................oogo.....', // r27
  '.......................ooo......', // r28
];

const TAIL_SLEEP: readonly string[] = [
  '................................', // r21
  '................................', // r22
  '................................', // r23
  '................................', // r24
  '.........................ooo....', // r25
  '........................ogwgo...', // r26
  '.......................oogggo...', // r27
  '.......................ooooo....', // r28
];

// Pixel heart (7x6)
const HEART_SPRITE: readonly string[] = [
  '.oo.oo.',
  'orropro',
  'orhrrro',
  '.orpro.',
  '..oro..',
  '...o...',
];

// Alert '!' speech badge (9x8)
const ALERT_BADGE: readonly string[] = [
  '.ooooooo.',
  'ouuuauuuo',
  'ouuuauuuo',
  'ouuuauuuo',
  'ouuuuuuuo',
  'ouuuauuuo',
  '.ooouooo.',
  '....o....',
];

// Pixel 'Z' (4x5) and small 'z' (3x3)
const BIG_Z: readonly string[] = [
  'zzzz',
  '..z.',
  '.z..',
  'z...',
  'zzzz',
];

const SMALL_Z: readonly string[] = [
  'qqq',
  '.q.',
  'qqq',
];

export function createPetCat(canvas: HTMLCanvasElement): PetCatController {
  canvas.width = GRID * SCALE;
  canvas.height = GRID * SCALE;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Unable to acquire 2D context for pixel cat');
  ctx.imageSmoothingEnabled = false;

  const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  let mood: PetMood = 'idle';
  let purrUntil = 0;
  let rafId = 0;
  let destroyed = false;
  let lastFrameKey = '';

  function px(x: number, y: number, color: string) {
    if (!ctx) return;
    const gx = Math.round(x);
    const gy = Math.round(y);
    if (gx < 0 || gy < 0 || gx >= GRID || gy >= GRID) return;
    ctx.fillStyle = color;
    ctx.fillRect(gx * SCALE, gy * SCALE, SCALE, SCALE);
  }

  function drawRows(rows: readonly string[], offsetX: number, offsetY: number) {
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      for (let c = 0; c < row.length; c++) {
        const ch = row[c];
        if (ch === '.') continue;
        const color = PALETTE[ch];
        if (color) px(offsetX + c, offsetY + r, color);
      }
    }
  }

  function drawEyes(headY: number, style: 'open' | 'blink' | 'wide' | 'focused' | 'happy' | 'sleep') {
    const top = headY + 15;
    if (style === 'open') {
      // Left eye (10..11, top..top+1) + right eye (19..20, top..top+1)
      px(10, top, PALETTE.h);
      px(11, top, PALETTE.e);
      px(10, top + 1, PALETTE.e);
      px(11, top + 1, PALETTE.e);

      px(19, top, PALETTE.h);
      px(20, top, PALETTE.e);
      px(19, top + 1, PALETTE.e);
      px(20, top + 1, PALETTE.e);
      return;
    }

    if (style === 'wide') {
      // Alert wide sparkling eyes (2x3)
      for (const ex of [10, 19]) {
        px(ex, top - 1, PALETTE.h);
        px(ex + 1, top - 1, PALETTE.e);
        px(ex, top, PALETTE.e);
        px(ex + 1, top, PALETTE.e);
        px(ex, top + 1, PALETTE.e);
        px(ex + 1, top + 1, PALETTE.h);
      }
      return;
    }

    if (style === 'focused') {
      // Thinking attentive eyes looking slightly down toward typing paws
      for (const ex of [10, 19]) {
        px(ex, top, PALETTE.e);
        px(ex + 1, top, PALETTE.h);
        px(ex, top + 1, PALETTE.e);
        px(ex + 1, top + 1, PALETTE.e);
      }
      return;
    }

    if (style === 'blink') {
      px(9, top + 1, PALETTE.o);
      px(10, top + 1, PALETTE.o);
      px(11, top + 1, PALETTE.o);
      px(19, top + 1, PALETTE.o);
      px(20, top + 1, PALETTE.o);
      px(21, top + 1, PALETTE.o);
      return;
    }

    if (style === 'happy') {
      // Joyful squinting ^ ^ eyes + extra rosy blush + happy pink smile
      px(9, top + 1, PALETTE.o);
      px(10, top, PALETTE.o);
      px(11, top + 1, PALETTE.o);
      px(19, top + 1, PALETTE.o);
      px(20, top, PALETTE.o);
      px(21, top + 1, PALETTE.o);
      // Extra blush sparkle
      px(7, headY + 17, PALETTE.p);
      px(23, headY + 17, PALETTE.p);
      // Cute happy open mouth accent
      px(15, headY + 19, PALETTE.p);
      return;
    }

    // sleeping: peaceful curved downward u u eyes
    px(9, top, PALETTE.o);
    px(10, top + 1, PALETTE.o);
    px(11, top, PALETTE.o);
    px(19, top, PALETTE.o);
    px(20, top + 1, PALETTE.o);
    px(21, top, PALETTE.o);
  }

  function drawTypingPaws(bodyY: number, phase: number) {
    // Erase resting paw area slightly and lift alternating paw with cute pink bean pad
    const liftLeft = phase === 0;
    const xBase = liftLeft ? 10 : 18;
    const yBase = bodyY + 26;

    // Fill original paw spot with soft cream belly shadow
    px(xBase, bodyY + 28, PALETTE.s);
    px(xBase + 1, bodyY + 28, PALETTE.s);
    px(xBase + 2, bodyY + 28, PALETTE.s);

    // Draw raised tapping paw 2px higher
    px(xBase, yBase - 1, PALETTE.o);
    px(xBase + 1, yBase - 1, PALETTE.o);
    px(xBase + 2, yBase - 1, PALETTE.o);
    px(xBase - 1, yBase, PALETTE.o);
    px(xBase, yBase, PALETTE.w);
    px(xBase + 1, yBase, PALETTE.p); // tiny pink paw pad!
    px(xBase + 2, yBase, PALETTE.w);
    px(xBase + 3, yBase, PALETTE.o);
    px(xBase, yBase + 1, PALETTE.o);
    px(xBase + 1, yBase + 1, PALETTE.o);
    px(xBase + 2, yBase + 1, PALETTE.o);

    // Tiny tap-spark beside lifted paw
    const sparkX = liftLeft ? 7 : 23;
    px(sparkX, yBase - 1, PALETTE.g);
  }

  function drawThinkingDots(step: number) {
    // 3 floating pixel dots '...' animating in a gentle wave above head
    const positions = [11, 15, 19];
    for (let i = 0; i < positions.length; i++) {
      const active = step === i;
      const y = active ? 2 : 4;
      const x = positions[i];
      // Crisp 2x2 dot with warm cocoa outline feel
      px(x, y, active ? PALETTE.d : PALETTE.g);
      px(x + 1, y, active ? PALETTE.d : PALETTE.g);
      px(x, y + 1, PALETTE.o);
      px(x + 1, y + 1, PALETTE.o);
    }
  }

  function drawAlertBadge(bob: number) {
    drawRows(ALERT_BADGE, 11, bob);
  }

  function drawHappyHeart(step: number) {
    // Smooth rising & gently swaying pixel heart above head
    const y = step === 0 ? 2 : step === 1 ? 1 : 0;
    const x = step === 1 ? 13 : 12;
    drawRows(HEART_SPRITE, x, y);
  }

  function drawSleepingZzz(step: number) {
    // Two gentle floating Z's rising above the curled kitten
    const yBig = 3 - (step % 3);
    const xBig = 19 + (step % 2);
    drawRows(BIG_Z, xBig, yBig);

    const ySmall = 5 - ((step + 1) % 3);
    const xSmall = 25;
    drawRows(SMALL_Z, xSmall, ySmall);
  }

  function drawShadow(narrow: boolean) {
    if (!ctx) return;
    ctx.fillStyle = 'rgba(61, 43, 31, 0.16)';
    const startX = narrow ? 9 : 7;
    const width = narrow ? 13 : 17;
    ctx.fillRect(startX * SCALE, 30 * SCALE, width * SCALE, SCALE);
    ctx.fillStyle = 'rgba(61, 43, 31, 0.08)';
    ctx.fillRect((startX + 2) * SCALE, 31 * SCALE, (width - 4) * SCALE, SCALE);
  }

  function computeFrameState(now: number) {
    const reduced = reducedMotionQuery.matches;
    const effectiveMood: PetMood = mood === 'idle' && now < purrUntil ? 'happy' : mood;

    let bodyY = 0;
    let headY = 0;
    let tailKind: 'rest' | 'out' | 'in' | 'sleep' = 'rest';
    let earKind: 'normal' | 'perked' | 'twitch' = 'normal';
    let eyeStyle: 'open' | 'blink' | 'wide' | 'focused' | 'happy' | 'sleep' = 'open';
    let pawPhase = -1;
    let effectStep = 0;

    if (effectiveMood === 'idle') {
      if (!reduced) {
        const breath = Math.floor(now / 900) % 2;
        headY = breath;
        const blinkCycle = now % 3800;
        if (blinkCycle > 3620) eyeStyle = 'blink';
        const tailCycle = Math.floor(now / 520) % 6;
        if (tailCycle === 1 || tailCycle === 2) tailKind = 'out';
        else if (tailCycle === 4) tailKind = 'in';
        const twitchCycle = now % 5400;
        if (twitchCycle > 5180) earKind = 'twitch';
      }
    } else if (effectiveMood === 'thinking') {
      eyeStyle = 'focused';
      if (reduced) {
        pawPhase = 0;
        effectStep = 1;
      } else {
        pawPhase = Math.floor(now / 170) % 2;
        effectStep = Math.floor(now / 260) % 3;
        headY = pawPhase === 0 ? 0 : 1;
        tailKind = pawPhase === 0 ? 'out' : 'in';
      }
    } else if (effectiveMood === 'alert') {
      earKind = 'perked';
      eyeStyle = 'wide';
      if (reduced) {
        effectStep = 0;
      } else {
        const bounce = Math.floor(now / 320) % 2;
        effectStep = bounce;
        tailKind = bounce === 0 ? 'out' : 'rest';
      }
    } else if (effectiveMood === 'happy') {
      eyeStyle = 'happy';
      if (reduced) {
        effectStep = 1;
      } else {
        const hop = Math.floor(now / 260) % 2;
        bodyY = hop === 0 ? 0 : -1;
        headY = bodyY;
        tailKind = hop === 0 ? 'out' : 'in';
        effectStep = Math.floor(now / 340) % 3;
      }
    } else {
      // sleeping
      eyeStyle = 'sleep';
      tailKind = 'sleep';
      headY = reduced ? 1 : 1 + (Math.floor(now / 1400) % 2);
      effectStep = reduced ? 1 : Math.floor(now / 700) % 3;
    }

    return {effectiveMood, bodyY, headY, tailKind, earKind, eyeStyle, pawPhase, effectStep};
  }

  function render(now: number) {
    if (destroyed || !ctx) return;
    const frame = computeFrameState(now);
    const key = `${frame.effectiveMood}|${frame.bodyY}|${frame.headY}|${frame.tailKind}|${frame.earKind}|${frame.eyeStyle}|${frame.pawPhase}|${frame.effectStep}`;
    if (key !== lastFrameKey) {
      lastFrameKey = key;
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      // 1. Ground shadow
      drawShadow(frame.bodyY < 0);

      // 2. Tail behind body
      const tailRows =
        frame.tailKind === 'sleep' ? TAIL_SLEEP
        : frame.tailKind === 'out' ? TAIL_SWAY_OUT
        : frame.tailKind === 'in' ? TAIL_SWAY_IN
        : TAIL_REST;
      drawRows(tailRows, 0, 21 + frame.bodyY);

      // 3. Sitting body
      drawRows(BODY_ROWS, 0, 21 + frame.bodyY);

      // 4. Typing paws overlay when thinking
      if (frame.pawPhase >= 0) {
        drawTypingPaws(frame.bodyY, frame.pawPhase);
      }

      // 5. Head
      drawRows(HEAD_ROWS, 0, 11 + frame.headY);

      // 6. Ears
      if (frame.earKind === 'perked') {
        drawRows(EARS_PERKED, 0, 7 + frame.headY);
      } else if (frame.earKind === 'twitch') {
        drawRows(EARS_TWITCH, 0, 8 + frame.headY);
      } else {
        drawRows(EARS_NORMAL, 0, 8 + frame.headY);
      }

      // 7. Eyes & facial expression
      drawEyes(frame.headY, frame.eyeStyle);

      // 8. Floating state indicator above head
      if (frame.effectiveMood === 'thinking') {
        drawThinkingDots(frame.effectStep);
      } else if (frame.effectiveMood === 'alert') {
        drawAlertBadge(frame.effectStep);
      } else if (frame.effectiveMood === 'happy') {
        drawHappyHeart(frame.effectStep);
      } else if (frame.effectiveMood === 'sleeping') {
        drawSleepingZzz(frame.effectStep);
      }
    }

    rafId = requestAnimationFrame(render);
  }

  rafId = requestAnimationFrame(render);

  return {
    setMood(nextMood: PetMood) {
      if (mood === nextMood) return;
      mood = nextMood;
      lastFrameKey = '';
    },
    getMood() {
      return mood;
    },
    triggerPurr() {
      purrUntil = performance.now() + 900;
      lastFrameKey = '';
    },
    destroy() {
      destroyed = true;
      cancelAnimationFrame(rafId);
    },
  };
}
