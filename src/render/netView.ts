import { BufferImageSource, Container, Graphics, Sprite, Text, Texture } from "pixi.js";
import { total } from "../core/multiset";
import { arcCount, Net, type Arc, type Port, type Transition } from "../core/net";
import { buildRange, connectionRange, EXPLOSION_TIME, placementClearance, POWERUP_LIFETIME, RESOLVED_LINGER, STARTER_SOURCE_LIMIT_EPOCH, type GoalStatus, type NodeKind, type PowerupOffer } from "../game/game";
import type { Game } from "../game/game";
import type { Powerup } from "../game/powerups";
import { PLACE_CAPACITIES, placeLevel, placeRadius } from "../game/placeSize";
import {
  distanceToPolyline,
  lerp,
  offsetPolyline,
  outsidePlace,
  pointAt,
  polylineLength,
  segmentInsideCircle,
  segmentInsideRect,
  subpath,
  transitionLayout,
  tokenSlots,
  type ArcRoute,
  type Pt,
} from "./geometry";
import { STORED_TOKEN_RADIUS, THEME, TOKEN_COLORS, TOKEN_RADIUS } from "./style";
import { drawBomb, drawToolIcon } from "./toolIcon";

const FLASH_TIME = 0.35;
const SHAKE_TIME = 0.3;
const MAX_ARROWHEADS = 5;
const HOP_HEIGHT = 18;
const PLUG_RADIUS = 5;
/** Extra pick tolerance around targets, in screen pixels. */
const PICK_SLOP = 12;
const PORT_PICK_SLOP = 20;
const GHOST_ALPHA = 0.3;
const BUILD_FADE_TIME = 0.25;
const REWARD_WIDTH = 48;
const REWARD_HEIGHT = 48;
const REWARD_GAP = 8;
const REWARD_PICK_SLOP = 4;
const APPEAR_TIME = 0.4;
const REWARD_EXIT_TIME = 0.3;
const REWARD_FLIGHT_TIME = 0.75;
const BALANCE_TWEEN_TIME = 0.25;
const STUBS_PER_CHUNK = 16;

function createVignette(): Sprite {
  const size = 128;
  const pixels = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const radius = Math.hypot(2 * x / (size - 1) - 1, 2 * y / (size - 1) - 1) / Math.SQRT2;
      const t = Math.max(0, Math.min(1, (radius - 0.15) / 0.85));
      pixels[(y * size + x) * 4 + 3] = Math.round(255 * t * t * (3 - 2 * t));
    }
  }
  const texture = new Texture({ source: new BufferImageSource({
    resource: pixels, width: size, height: size, format: "rgba8unorm", scaleMode: "linear",
  }) });
  const sprite = new Sprite(texture);
  sprite.once("destroyed", () => texture.destroy(true));
  return sprite;
}

/** What a tap at some point of the world hits. */
export type Pick =
  | { kind: "bomb"; id: string }
  | { kind: "reward"; id: string; index: number }
  | { kind: "port"; tid: string; index: number }
  | { kind: "transition"; id: string }
  | { kind: "place"; id: string }
  | { kind: "arc"; id: string }
  | { kind: "empty"; x: number; y: number };

/** What the input controller wants shown on top of the net. */
export interface Overlay {
  bombPreview?: boolean;
  capacityPreview?: boolean;
  /** Pointer position in world coordinates, if known. */
  pointer?: Pt;
  /** Picks whose tap would have an effect or give feedback. */
  hoverAction?: (pick: Pick) => boolean;
  /** Ordinary transition firing should not trace the transition's connections. */
  suppressTransitionConnections?: boolean;
  /** Shows the build range and a preview of the node to build under the pointer. */
  build?: { kind: NodeKind; ports?: Port[]; capacity?: number; connection?: { tid: string; index: number }; bridgeTo?: { tid: string; index: number }; fromPlace?: string; position?: Pt; canPlace?: (x: number, y: number) => boolean };
  /** Prospective arc between an existing place and an open transition port. */
  connection?: { tid: string; index: number; pid: string };
  /** Picks the active brush can act on; they are highlighted. */
  target?: (pick: Pick) => boolean;
  /** Nodes and ports reachable from a node preview at the given world position. */
  previewTarget?: (pick: Pick, point: Pt) => boolean;
  /** The active brush removes things. */
  removing?: boolean;
  /** Edit target held under the pointer; no mutation happens until release. */
  pressed?: Pick;
  /** The open port waiting to be connected to a place. */
  selected?: { tid: string; index: number };
  /** The place waiting to be connected to an open port. */
  selectedPlace?: string;
}

interface PortStub {
  tid: string;
  index: number;
  port: Port;
  /** Where the stub leaves the transition's outline, and its loose end. */
  edge: Pt;
  plug: Pt;
}

interface TransitionNode {
  t: Transition;
  container: Container;
  gfx: Graphics;
  deniedAt: number;
  deniedColor: number;
  balance: Map<string, { position: Pt; from: Pt; target: Pt; elapsed: number }>;
  staticKey?: string;
}

interface StubChunk {
  root: Container;
  gfx: Graphics;
  labels: Container;
  signature: string;
}

interface PortGlow {
  gfx: Graphics;
  mode?: "normal" | "selected" | "disabled";
}

interface BalanceToken {
  key: string;
  color: number;
  group?: number;
  offset?: Pt;
}

interface TokenLane {
  points: Pt[];
  length: number;
}

interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function overlaps(a: Bounds, b: Bounds): boolean {
  return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
}

interface RewardNode {
  offer: PowerupOffer;
  root: Container;
  timer: Graphics;
  choices: { root: Container; background: Graphics; border: Graphics }[];
  removedAt?: number;
  selected?: number;
}

/** Draws the net in world coordinates and tells which part of it lies under a point. */
export class NetView {
  readonly root = new Container();
  uiScale = 1;
  overlay: Overlay = {};
  rewardTarget?: (choice: Powerup) => Pt;
  private readonly rangeLayer = new Container();
  private readonly vignette = createVignette();
  private readonly rangeBackground = new Graphics();
  private readonly rangeArea = new Graphics();
  private readonly rangeMask = new Graphics();
  private readonly reachableArea = new Container();
  private readonly reachMask = new Graphics();
  private reachKey = "";
  private readonly collisionArea = new Graphics();
  private rangeFade = 0;
  private rangeVersion = -1;
  private rangeKind?: NodeKind;
  private rangeViewport?: { x: number; y: number; width: number; height: number };
  private readonly ghostLayer = new Container();
  private readonly removalBackground = new Graphics();
  private readonly ghostArcLayer = new Graphics();
  private readonly ghostPlaceLayer = new Graphics();
  private readonly arcContainer = new Container();
  private readonly arcLayer = new Graphics();
  private readonly focusArcLayer = new Graphics();
  private readonly xrayArcLayer = new Graphics();
  private readonly xrayTokenLayer = new Graphics();
  private readonly xrayOccluders = new Map<string, Set<string>>();
  private readonly stubLayer = new Container();
  private readonly stubChunks: StubChunk[] = [];
  private readonly placeLayer = new Graphics();
  private readonly tokenLayer = new Graphics();
  private readonly overlayContainer = new Container();
  private readonly overlayLayer = new Graphics();
  private readonly bombContainer = new Container();
  private readonly bombLayer = new Graphics();
  private readonly bombLabels = new Map<string, Text>();
  private readonly buildPreview = new Graphics();
  private readonly portGlowLayer = new Container();
  private readonly portGlows = new Map<string, PortGlow>();
  private readonly rewardLayer = new Container();
  private rewardVersion = -1;
  private rewards: RewardNode[] = [];
  private readonly transitionLayer = new Container();
  private readonly labelLayer = new Container();
  /** Labels that belong to arcs and transitions; rebuilt with them. */
  private readonly staticLabels = new Container();
  private readonly stubLabels = new Container();
  private builtVersion = -1;
  private placeDrawKey = "";
  private viewport?: Bounds;
  private readonly overflowTexts = new Map<string, Text>();
  private readonly transitions = new Map<string, TransitionNode>();
  private readonly firingEffects = new Map<string, { attraction: number; emission: number }>();
  private readonly sourceOrigins = new Map<number, Pt>();
  private readonly routes = new Map<string, ArcRoute>();
  private readonly visibleRoutes = new Map<string, Pt[]>();
  private readonly routeBounds = new Map<string, Bounds>();
  private readonly tokenLanes = new Map<string, Map<number, TokenLane>>();
  private readonly layouts = new Map<string, ReturnType<typeof transitionLayout>>();
  private readonly previewLabels = new Container();
  private stubs: PortStub[] = [];
  private readonly placeDeniedAt = new Map<string, { at: number; color: number }>();
  private ripples: { x: number; y: number; at: number; color: number }[] = [];
  constructor(private readonly game: Game) {
    this.arcContainer.addChild(this.arcLayer, this.focusArcLayer);
    this.xrayArcLayer.alpha = 0.5;
    this.xrayTokenLayer.alpha = 0.5;
    this.ghostLayer.alpha = GHOST_ALPHA;
    this.ghostLayer.addChild(this.removalBackground, this.ghostArcLayer, this.ghostPlaceLayer);
    this.rangeArea.mask = this.rangeMask;
    this.reachableArea.addChild(this.rangeArea, this.rangeMask);
    this.rangeLayer.addChild(this.rangeBackground, this.reachableArea, this.reachMask, this.collisionArea);
    this.rangeLayer.visible = false;
    const background = new Container();
    background.addChild(this.rangeLayer, this.vignette);
    this.root.addChild(
      background,
      this.ghostLayer,
      this.arcContainer,
      this.stubLayer,
      this.placeLayer,
      this.transitionLayer,
      this.tokenLayer,
      this.labelLayer,
      this.overlayContainer,
      this.rewardLayer,
    );
    this.labelLayer.addChild(this.xrayArcLayer, this.xrayTokenLayer, this.staticLabels, this.stubLabels, this.previewLabels);
    this.bombContainer.addChild(this.bombLayer);
    this.labelLayer.addChild(this.bombContainer);
    this.buildPreview.label = "build-preview";
    this.buildPreview.alpha = 0.65;
    this.previewLabels.alpha = 0.65;
    this.overlayContainer.addChild(this.overlayLayer, this.buildPreview, this.portGlowLayer);
    const stopFire = game.sim.onFire((e) => {
      if (this.root.destroyed) return;
      const n = this.transitions.get(e.transitionId);
      const transition = game.sim.net.transitions.get(e.transitionId)!;
      if (transition.kind !== "source" && total(e.consumed) > 0) this.recordFiringEffect(e.transitionId, "attraction", e.time);
      if (n) {
        if (n.t.kind === "source" && n.t.supply !== undefined) {
          const position = n.balance.get(String(n.t.supply))?.position;
          if (position) this.sourceOrigins.set(e.firingId, { ...position });
        }
      }
    });
    const stopComplete = game.sim.onComplete((e) => {
      if (this.root.destroyed) return;
      const transition = game.sim.net.transitions.get(e.transitionId)!;
      if (transition.kind !== "sink" && total(e.produced) > 0) this.recordFiringEffect(e.transitionId, "emission", e.time);
    });
    this.root.once("destroyed", () => {
      stopFire();
      stopComplete();
    });
  }

  private recordFiringEffect(id: string, phase: "attraction" | "emission", time: number): void {
    const effect = this.firingEffects.get(id) ?? { attraction: -Infinity, emission: -Infinity };
    effect[phase] = time;
    this.firingEffects.set(id, effect);
  }

  update(dt: number, viewport: { x: number; y: number; width: number; height: number }): void {
    const now = this.game.sim.time;
    this.viewport = { left: viewport.x, top: viewport.y, right: viewport.x + viewport.width, bottom: viewport.y + viewport.height };
    if (this.builtVersion !== this.game.sim.net.version) this.buildStatic();
    for (const [id, effect] of this.firingEffects) {
      if (!this.game.sim.net.transitions.has(id) || now - Math.max(effect.attraction, effect.emission) >= FLASH_TIME) {
        this.firingEffects.delete(id);
      }
    }
    this.removalBackground.clear();
    if (this.overlay.removing && !this.game.complete) {
      this.removalBackground.rect(viewport.x, viewport.y, viewport.width, viewport.height)
        .fill({ color: THEME.removal, alpha: 0.28 });
    }
    this.updateBuildArea(dt, viewport);
    this.vignette.position.set(viewport.x, viewport.y);
    this.vignette.width = viewport.width;
    this.vignette.height = viewport.height;
    this.vignette.alpha = this.game.paused || (this.overlay.removing && !this.game.complete) ? 0.07 : 0.035;
    this.drawPlaces();
    for (const n of this.transitions.values()) {
      const { w, h } = this.layouts.get(n.t.id)!.bar;
      const pad = Math.max(w, h) / 2 + 40;
      n.container.visible = n.t.kind === "sink" || n.t.supply !== undefined || overlaps(this.viewport, {
        left: n.t.x - pad, right: n.t.x + pad, top: n.t.y - pad, bottom: n.t.y + pad,
      });
      if (n.container.visible) this.drawTransition(n, now, dt);
    }
    this.drawInFlight();
    this.drawBombs();
    const hover = this.overlay.pointer ? this.pick(this.overlay.pointer) : undefined;
    this.drawOverlay(now, this.game.complete ? undefined : hover);
    this.drawRewards(hover);
  }

  capture<T>(viewport: { x: number; y: number; width: number; height: number }, render: () => T): T {
    const overlay = this.overlay;
    const layers = [this.rangeLayer, this.removalBackground, this.overlayContainer, this.previewLabels, this.rewardLayer, this.focusArcLayer];
    const visibility = layers.map((layer) => layer.visible);
    try {
      this.overlay = {};
      this.update(0, viewport);
      for (const layer of layers) layer.visible = false;
      return render();
    } finally {
      this.overlay = overlay;
      this.update(0, viewport);
      layers.forEach((layer, index) => { layer.visible = visibility[index]; });
    }
  }

  private updateBuildArea(dt: number, viewport: { x: number; y: number; width: number; height: number }): void {
    const active = !!this.overlay.build && !this.game.complete;
    this.rangeFade = Math.max(0, Math.min(1, this.rangeFade + (active ? dt : -dt) / BUILD_FADE_TIME));
    this.rangeLayer.visible = this.rangeFade > 0;
    if (!this.rangeLayer.visible) return;
    this.rangeLayer.alpha = this.rangeFade;
    const build = this.overlay.build;
    if (build) {
      const net = this.game.sim.net;
      const origin = build.fromPlace ? net.places.get(build.fromPlace)
        : build.connection ? net.transitions.get(build.connection.tid) : undefined;
      const radius = origin ? this.game.connectionRange(origin) : 0;
      const key = origin ? `${origin.id}:${origin.x}:${origin.y}:${radius}` : "";
      if (key !== this.reachKey) {
        this.reachKey = key;
        this.reachMask.clear();
        if (origin) this.reachMask.circle(origin.x, origin.y, radius).fill(0xffffff);
        this.reachableArea.mask = origin ? this.reachMask : null;
      }
    }
    const kind = this.overlay.build?.kind ?? this.rangeKind;
    if (this.rangeVersion !== this.game.sim.net.version || this.rangeKind !== kind) {
      this.rangeVersion = this.game.sim.net.version;
      this.rangeKind = kind;
      const net = this.game.sim.net;
      const nodes = net.liveNodes();
      this.rangeMask.clear();
      for (const n of nodes) this.rangeMask.circle(n.x, n.y, buildRange(n)).fill(0xffffff);
      this.rangeArea.visible = nodes.length > 0;
      this.collisionArea.clear();
      if (kind) {
        for (const node of [...net.places.values(), ...net.transitions.values()]) {
          const otherKind = net.places.has(node.id) ? "place" : "transition";
          this.collisionArea.circle(node.x, node.y, placementClearance(kind, otherKind)).fill(THEME.buildOutside);
        }
      }
    }
    const { x, y, width, height } = viewport;
    const previous = this.rangeViewport;
    if (!previous || previous.x !== x || previous.y !== y || previous.width !== width || previous.height !== height) {
      this.rangeViewport = { ...viewport };
      this.rangeBackground.clear().rect(x, y, width, height).fill(THEME.buildOutside);
      this.rangeArea.clear().rect(x, y, width, height).fill(THEME.background);
    }
  }

  /** Feedback for a tap that had no effect. */
  deny(pick: Pick, build = false): void {
    const now = this.game.sim.time;
    const color = build ? THEME.buildInvalid : THEME.warn;
    if (pick.kind === "transition" || pick.kind === "port") {
      const n = this.transitions.get(pick.kind === "port" ? pick.tid : pick.id);
      if (n) Object.assign(n, { deniedAt: now, deniedColor: color });
    } else if (pick.kind === "place") this.placeDeniedAt.set(pick.id, { at: now, color });
    else if (pick.kind === "empty") this.ripples.push({ x: pick.x, y: pick.y, at: now, color });
    else if (pick.kind === "bomb") {
      const bomb = this.game.bombs.get(pick.id);
      if (bomb) this.ripples.push({ x: bomb.x, y: bomb.y, at: now, color });
    }
  }

  rewardCollected(offer: PowerupOffer, index: number): void {
    const reward = this.rewards.find((item) => item.offer.id === offer.id);
    if (reward) {
      reward.selected = index;
      reward.removedAt = this.game.sim.time;
    }
  }

  /** The topmost live part of the net at world point `p`: plugs, then transitions, places and arcs. */
  pick(p: Pt): Pick {
    const net = this.game.sim.net;
    if (this.builtVersion !== net.version) this.buildStatic();
    const scale = this.root.scale.x || 1;
    for (const offer of [...this.game.offers.values()].reverse()) {
      if (this.game.sim.time >= offer.expiresAt) continue;
      const x = (p.x - offer.x) * scale / this.uiScale;
      const y = (p.y - offer.y) * scale / this.uiScale;
      for (const index of [0, 1]) {
        const center = (index - 0.5) * (REWARD_WIDTH + REWARD_GAP);
        if (Math.abs(x - center) <= REWARD_WIDTH / 2 + REWARD_PICK_SLOP
          && Math.abs(y) <= REWARD_HEIGHT / 2 + REWARD_PICK_SLOP) {
          return { kind: "reward", id: offer.id, index };
        }
      }
    }
    const slop = PICK_SLOP / (this.root.scale.x || 1);
    for (const bomb of [...this.game.bombs.values()].reverse()) {
      if (Math.hypot(bomb.x - p.x, bomb.y - p.y) <= 17 + slop / 2) return { kind: "bomb", id: bomb.id };
    }
    const closest = <T>(items: Iterable<T>, dist: (x: T) => number, max: number): T | undefined => {
      let best: T | undefined;
      let bestD = max;
      for (const x of items) {
        const d = dist(x);
        if (d < bestD) [best, bestD] = [x, d];
      }
      return best;
    };
    const live = <T extends { ghost?: boolean }>(m: Map<string, T>) => [...m.values()].filter((x) => !x.ghost);
    const transitions = live(net.transitions);
    const places = live(net.places);
    const insideNode = transitions.some((t) => {
      const { w, h } = this.layouts.get(t.id)!.bar;
      return Math.abs(p.x - t.x) <= w / 2 && Math.abs(p.y - t.y) <= h / 2;
    }) || places.some((place) => Math.hypot(p.x - place.x, p.y - place.y) <= placeRadius(place.capacity));
    const stub = insideNode ? undefined : closest(this.stubs, (s) => {
      const radius = 8 + PORT_PICK_SLOP / scale;
      const distance = Math.hypot(s.plug.x - p.x, s.plug.y - p.y);
      return distance < radius ? distance : Infinity;
    }, Infinity);
    if (stub) return { kind: "port", tid: stub.tid, index: stub.index };
    const t = closest(
      transitions,
      (t) => {
        const { w, h } = this.layouts.get(t.id)!.bar;
        return Math.abs(t.x - p.x) <= w / 2 + slop && Math.abs(t.y - p.y) <= h / 2 + slop ? Math.hypot(t.x - p.x, t.y - p.y) : Infinity;
      },
      Infinity,
    );
    if (t) return { kind: "transition", id: t.id };
    const place = closest(places, (q) => Math.hypot(q.x - p.x, q.y - p.y) - placeRadius(q.capacity), slop / 2);
    if (place) return { kind: "place", id: place.id };
    const reach = 5 + slop;
    const area = { left: p.x - reach, right: p.x + reach, top: p.y - reach, bottom: p.y + reach };
    const arc = closest(live(net.arcs), (a) => overlaps(area, this.routeBounds.get(a.id)!)
      ? distanceToPolyline(p, this.visibleRoute(a)) : Infinity, reach);
    if (arc) return { kind: "arc", id: arc.id };
    return { kind: "empty", x: p.x, y: p.y };
  }

  private drawRewards(hover?: Pick): void {
    const now = this.game.sim.time;
    if (this.rewardVersion !== this.game.offerVersion) {
      this.rewardVersion = this.game.offerVersion;
      for (const reward of this.rewards) {
        if (!this.game.offers.has(reward.offer.id) && reward.removedAt === undefined) reward.removedAt = now;
      }
      for (const offer of this.game.offers.values()) {
        if (this.rewards.some((reward) => reward.offer.id === offer.id)) continue;
        const root = new Container();
        const timer = new Graphics();
        const choices: RewardNode["choices"] = [];
        for (const [index, choice] of offer.choices.entries()) {
          const x = (index - 0.5) * (REWARD_WIDTH + REWARD_GAP);
          const item = new Container();
          item.position.set(x, 0);
          const background = new Graphics().roundRect(-REWARD_WIDTH / 2, -REWARD_HEIGHT / 2, REWARD_WIDTH, REWARD_HEIGHT, 8).fill(0xb9b8b4);
          const border = new Graphics();
          const icon = new Graphics();
          item.addChild(background, border, icon);
          if (choice.kind === "coins") {
            icon.circle(0, 0, 13).fill(0xdd8a25);
            const amount = new Text({ text: String(choice.amount), style: { fontFamily: THEME.font, fontSize: 11, fill: 0xffffff, fontWeight: "bold" } });
            amount.anchor.set(0.5);
            item.addChild(amount);
          } else {
            drawToolIcon(icon, choice.kind === "kit" ? { kind: "kit", kit: choice.kit } : { kind: choice.kind });
            if (choice.kind === "kit" || choice.kind === "bomb") {
              const badge = new Graphics().circle(19, 19, 10).fill(0xdd8a25);
              const price = new Text({ text: String(choice.price), style: { fontFamily: THEME.font, fontSize: 11, fill: 0xffffff, fontWeight: "bold" } });
              price.anchor.set(0.5);
              price.position.set(19, 19);
              item.addChild(badge, price);
            }
          }
          root.addChild(item);
          choices.push({ root: item, background, border });
        }
        root.addChild(timer);
        this.rewardLayer.addChild(root);
        this.rewards.push({ offer, root, timer, choices });
      }
    }
    const scale = (this.root.scale.x || 1) / this.uiScale;
    for (const reward of this.rewards) {
      const { offer, root, timer, choices, removedAt, selected } = reward;
      const enter = Math.max(0, Math.min(1, (now - (offer.expiresAt - POWERUP_LIFETIME)) / APPEAR_TIME));
      const exit = removedAt === undefined ? 1 : Math.max(0, 1 - (now - removedAt) / REWARD_EXIT_TIME);
      const flight = removedAt === undefined ? 0 : Math.max(0, Math.min(1, (now - removedAt) / REWARD_FLIGHT_TIME));
      root.position.set(offer.x, offer.y);
      root.scale.set(selected === undefined ? (0.75 + 0.25 * (1 - (1 - enter) ** 3)) * (0.75 + 0.25 * exit) / scale : 1 / scale);
      root.alpha = selected === undefined ? enter * exit : 1;
      choices.forEach((item, index) => {
        const chosen = selected === index;
        const hovered = removedAt === undefined && hover?.kind === "reward" && hover.id === offer.id && hover.index === index
          && this.overlay.hoverAction?.(hover);
        item.background.alpha = 0.72 + 0.2 * Math.sin(now * 3);
        item.border.clear().roundRect(-REWARD_WIDTH / 2, -REWARD_HEIGHT / 2, REWARD_WIDTH, REWARD_HEIGHT, 8)
          .stroke({ width: chosen || hovered ? 4 : 2, color: chosen ? 0x32944c : THEME.ink });
        item.root.alpha = selected === undefined || chosen ? 1 : exit;
        const startX = (index - 0.5) * (REWARD_WIDTH + REWARD_GAP);
        if (chosen) {
          const move = Math.max(0, (flight - 0.2) / 0.8);
          const target = this.rewardTarget?.(offer.choices[index]) ?? { x: offer.x, y: offer.y + 200 / scale };
          const ease = 1 - (1 - move) ** 3;
          item.root.position.set(startX + ((target.x - offer.x) * scale - startX) * ease, (target.y - offer.y) * scale * ease);
          item.root.scale.set(1 + 0.12 * Math.sin(Math.PI * Math.min(1, flight * 2)));
          item.root.alpha = Math.min(1, (1 - flight) * 4);
        } else {
          item.root.position.set(startX, 0);
          item.root.scale.set(hovered ? 1.08 : 1);
        }
      });
      timer.alpha = selected === undefined ? 1 : exit;
      const width = 2 * REWARD_WIDTH + REWARD_GAP;
      const left = Math.max(0, Math.min(1, (offer.expiresAt - this.game.sim.time) / POWERUP_LIFETIME));
      timer.clear().roundRect(-width / 2, -REWARD_HEIGHT / 2 - 7, width, 3, 1.5).fill(THEME.muted)
        .roundRect(-width / 2, -REWARD_HEIGHT / 2 - 7, width * left, 3, 1.5).fill(0x5ba76a);
    }
    this.rewards = this.rewards.filter((reward) => {
      const duration = reward.selected === undefined ? REWARD_EXIT_TIME : REWARD_FLIGHT_TIME;
      if (reward.removedAt === undefined || now - reward.removedAt < duration) return true;
      reward.root.destroy({ children: true });
      return false;
    });
  }

  /** (Re)builds arcs, ports, transitions and labels whenever the net's structure changes. */
  private buildStatic(): void {
    this.builtVersion = this.game.sim.net.version;
    this.arcLayer.clear();
    this.ghostArcLayer.clear();
    for (const c of this.staticLabels.removeChildren()) c.destroy();
    for (const t of this.overflowTexts.values()) t.destroy();
    this.overflowTexts.clear();
    this.routes.clear();
    this.visibleRoutes.clear();
    this.routeBounds.clear();
    this.tokenLanes.clear();
    this.buildRoutes();
    for (const arc of this.game.sim.net.arcs.values()) {
      const route = this.routes.get(arc.id)!;
      const pts = outsidePlace(route.pts, placeRadius(this.game.sim.net.places.get(route.placeId)!.capacity));
      this.visibleRoutes.set(arc.id, route.fromPlace ? pts : pts.reverse());
      this.routeBounds.set(arc.id, {
        left: Math.min(...pts.map((p) => p.x)), right: Math.max(...pts.map((p) => p.x)),
        top: Math.min(...pts.map((p) => p.y)), bottom: Math.max(...pts.map((p) => p.y)),
      });
    }
    this.drawArcs();
    this.drawStubs();
    this.buildTransitions();
    this.buildPlaceLabels();
  }

  /**
   * Spreads the arcs and open ports on each side of a transition across its bar, ordered to avoid
   * crossings. Open ports prefer their flow side, but flip away from connected arcs.
   */
  private buildRoutes(): void {
    const net = this.game.sim.net;
    this.layouts.clear();
    this.stubs = [];
    for (const t of net.transitions.values()) {
      const layout = transitionLayout(net, t, this.game.portrait);
      this.layouts.set(t.id, layout);
      for (const [id, route] of layout.routes) this.routes.set(id, route);
      this.stubs.push(...layout.stubs);
    }
  }

  private clearSide(t: Transition, preferred: -1 | 1): -1 | 1 {
    const counts = this.layouts.get(t.id)!.sideCounts;
    const other = preferred === -1 ? 1 : -1;
    return counts[preferred] > counts[other] ? other : preferred;
  }

  /** The drawn part of an arc: from the place's outline to the transition's outline, in arc direction. */
  private visibleRoute(arc: Arc): Pt[] {
    return this.visibleRoutes.get(arc.id)!;
  }

  /** Arcs are drawn in the color of the tokens they move (ink for "any"), with one arrowhead per token. */
  private drawArcs(): void {
    const net = this.game.sim.net;
    this.xrayArcLayer.clear();
    this.xrayOccluders.clear();
    const occluders = [
      ...[...net.places.values()].filter((place) => !place.ghost).map((place) => {
        const radius = placeRadius(place.capacity) + 2.5;
        return { id: place.id, node: place, radius, w: 0, h: 0, bounds: {
          left: place.x - radius, right: place.x + radius, top: place.y - radius, bottom: place.y + radius,
        } };
      }),
      ...[...net.transitions.values()].filter((transition) => !transition.ghost).map((transition) => {
        const { w, h } = this.layouts.get(transition.id)!.bar;
        return { id: transition.id, node: transition, radius: 0, w: w + 3, h: h + 3, bounds: {
          left: transition.x - w / 2 - 1.5, right: transition.x + w / 2 + 1.5,
          top: transition.y - h / 2 - 1.5, bottom: transition.y + h / 2 + 1.5,
        } };
      }),
    ];
    for (const arc of net.arcs.values()) {
      const pts = this.visibleRoute(arc);
      const color = arc.color ? TOKEN_COLORS[arc.color] : THEME.ink;
      const g = arc.ghost ? this.ghostArcLayer : this.arcLayer;
      const label = this.drawArrow(g, pts, color, arcCount(arc));
      if (label && !arc.ghost) this.staticLabels.addChild(label);
      if (arc.ghost) continue;
      const hiddenNodes = new Set<string>();
      const candidates = occluders.filter((node) =>
        node.id !== arc.from && node.id !== arc.to && overlaps(node.bounds, this.routeBounds.get(arc.id)!));
      let distance = 0;
      let hidden = false;
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        const length = Math.hypot(b.x - a.x, b.y - a.y);
        const intervals: [number, number][] = [];
        for (const node of candidates) {
          const interval = node.radius ? segmentInsideCircle(a, b, node.node, node.radius)
            : segmentInsideRect(a, b, node.node, node.w, node.h);
          if (interval) {
            intervals.push(interval);
            hiddenNodes.add(node.id);
          }
        }
        const merged: [number, number][] = [];
        for (const interval of intervals.sort((a, b) => a[0] - b[0])) {
          const last = merged.at(-1);
          if (last && interval[0] <= last[1]) last[1] = Math.max(last[1], interval[1]);
          else merged.push(interval);
        }
        for (const [enter, exit] of merged) {
          this.dashedPath(this.xrayArcLayer, [lerp(a, b, enter), lerp(a, b, exit)], 1, distance + enter * length);
          hidden = true;
        }
        distance += length;
      }
      if (hidden) this.xrayArcLayer.stroke({ width: 4, color, cap: "butt", join: "round" });
      if (hiddenNodes.size) this.xrayOccluders.set(arc.id, hiddenNodes);
    }
  }

  /** Dangling stubs of open ports, each with a plug at its loose end. */
  private drawStubs(): void {
    const activePorts = new Set<string>();
    for (const stub of this.stubs) {
      const key = `${stub.tid}:${stub.index}`;
      activePorts.add(key);
      let glow = this.portGlows.get(key);
      if (!glow) {
        glow = { gfx: new Graphics() };
        this.portGlowLayer.addChild(glow.gfx);
        this.portGlows.set(key, glow);
      }
      glow.gfx.position.set(stub.plug.x, stub.plug.y);
    }
    for (const [key, glow] of this.portGlows) {
      if (activePorts.has(key)) continue;
      glow.gfx.destroy();
      this.portGlows.delete(key);
    }
    const count = Math.ceil(this.stubs.length / STUBS_PER_CHUNK);
    for (let i = 0; i < count; i++) {
      const stubs = this.stubs.slice(i * STUBS_PER_CHUNK, (i + 1) * STUBS_PER_CHUNK);
      const signature = JSON.stringify(stubs.map((s) =>
        [s.edge.x, s.edge.y, s.plug.x, s.plug.y, s.port.dir, s.port.color, arcCount(s.port)]));
      let node = this.stubChunks[i];
      if (!node) {
        const root = new Container();
        const gfx = new Graphics();
        const labels = new Container();
        root.addChild(gfx);
        this.stubLayer.addChild(root);
        this.stubLabels.addChild(labels);
        node = { root, gfx, labels, signature: "" };
        this.stubChunks.push(node);
      }
      if (node.signature === signature) continue;
      node.signature = signature;
      node.gfx.clear();
      for (const label of node.labels.removeChildren()) label.destroy();
      for (const stub of stubs) this.drawStub(node.gfx, stub, node.labels);
    }
    while (this.stubChunks.length > count) {
      const node = this.stubChunks.pop()!;
      node.root.destroy({ children: true });
      node.labels.destroy({ children: true });
    }
  }

  private drawStub(g: Graphics, s: PortStub, labels: Container, color = s.port.color ? TOKEN_COLORS[s.port.color] : THEME.ink): void {
    const len = Math.hypot(s.plug.x - s.edge.x, s.plug.y - s.edge.y);
    const ux = (s.plug.x - s.edge.x) / len;
    const uy = (s.plug.y - s.edge.y) / len;
    const loose = { x: s.plug.x - ux * PLUG_RADIUS, y: s.plug.y - uy * PLUG_RADIUS };
    const pts = s.port.dir === "in" ? [loose, s.edge] : [s.edge, { x: loose.x - ux * 2, y: loose.y - uy * 2 }];
    const label = this.drawArrow(g, pts, color, arcCount(s.port), 0.6, true);
    if (label) labels.addChild(label);
    this.dashedCircle(g, s.plug, PLUG_RADIUS, color, 2);
  }

  /** A polyline with `count` arrowheads at its end; returns a count label if there are too many to draw. */
  private drawArrow(g: Graphics, pts: Pt[], color: number, count: number, size = 1, dashed = false): Text | undefined {
    const b = pts[pts.length - 1];
    const a = pts[pts.length - 2] ?? b;
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const ux = (b.x - a.x) / len;
    const uy = (b.y - a.y) / len;
    const head = 20 * size;
    const spacing = 13 * size;
    const heads = Math.min(count, MAX_ARROWHEADS);

    this.strokeArc(g, pts, color, size < 1 ? 2 : 4, dashed, size);
    for (let i = 0; i < heads; i++) {
      const tx = b.x - ux * spacing * i;
      const ty = b.y - uy * spacing * i;
      g.poly([
        tx, ty,
        tx - ux * head - uy * head * 0.5, ty - uy * head + ux * head * 0.5,
        tx - ux * head * 0.65, ty - uy * head * 0.65,
        tx - ux * head + uy * head * 0.5, ty - uy * head - ux * head * 0.5,
      ]).fill(color).stroke({ width: 2, color: THEME.background, join: "round" });
    }
    if (count > MAX_ARROWHEADS) {
      const label = new Text({ text: `×${count}`, style: { fontFamily: THEME.font, fontSize: 14, fill: color, fontWeight: "bold" } });
      label.anchor.set(0.5);
      label.position.set(b.x - ux * (spacing * heads + 14) - uy * 14, b.y - uy * (spacing * heads + 14) + ux * 14);
      return label;
    }
    return undefined;
  }

  private strokeArc(g: Graphics, pts: Pt[], color: number, width: number, dashed: boolean, size = 1): void {
    const end = pts.at(-1)!;
    const before = pts.at(-2) ?? end;
    const length = Math.hypot(end.x - before.x, end.y - before.y) || 1;
    const shaft = [...pts.slice(0, -1), {
      x: end.x - (end.x - before.x) / length * 10 * size,
      y: end.y - (end.y - before.y) / length * 10 * size,
    }];
    if (!dashed) {
      g.moveTo(shaft[0].x, shaft[0].y);
      for (const point of shaft.slice(1)) g.lineTo(point.x, point.y);
    } else {
      this.dashedPath(g, shaft, size);
    }
    g.stroke({ width, color, cap: "round", join: "round" });
  }

  private dashedPath(g: Graphics, pts: Pt[], size: number, offset = 0): void {
    const dash = 5;
    const period = size < 1 ? 10 : 12;
    let distance = offset;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const segment = Math.hypot(b.x - a.x, b.y - a.y);
      if (segment === 0) continue;
      for (let d = Math.floor(distance / period) * period; d < distance + segment; d += period) {
        const start = Math.max(distance, d), stop = Math.min(distance + segment, d + dash);
        if (stop <= start) continue;
        const from = lerp(a, b, (start - distance) / segment);
        const to = lerp(a, b, (stop - distance) / segment);
        g.moveTo(from.x, from.y).lineTo(to.x, to.y);
      }
      distance += segment;
    }
  }

  private buildTransitions(): void {
    for (const [id, node] of this.transitions) {
      if (this.game.sim.net.transitions.has(id)) continue;
      node.container.destroy({ children: true });
      this.transitions.delete(id);
    }
    for (const t of this.game.sim.net.transitions.values()) {
      const previous = this.transitions.get(t.id);
      if (previous) {
        previous.staticKey = undefined;
        continue;
      }
      const container = new Container();
      container.position.set(t.x, t.y);
      const gfx = new Graphics();
      if (t.kind === "sink") gfx.context.batchMode = "batch";
      container.addChild(gfx);
      if (t.ghost) container.alpha = GHOST_ALPHA;
      const node: TransitionNode = { t, container, gfx, deniedAt: -Infinity, deniedColor: THEME.warn, balance: new Map() };
      this.transitions.set(t.id, node);
      this.transitionLayer.addChild(container);
    }
  }

  private buildPlaceLabels(): void {
    for (const p of this.game.sim.net.places.values()) {
      if (p.ghost) continue;
      const txt = new Text({ text: "", style: { fontFamily: THEME.font, fontSize: 13, fill: THEME.ink, fontWeight: "bold" } });
      txt.anchor.set(0.5);
      const radius = placeRadius(p.capacity);
      txt.position.set(p.x + radius * 0.8, p.y - radius * 0.8);
      this.labelLayer.addChild(txt);
      this.overflowTexts.set(p.id, txt);
    }
  }

  private drawPlaces(): void {
    const sim = this.game.sim;
    const now = sim.time;
    const places = [...sim.net.places.values()].filter((place) => {
      const radius = placeRadius(place.capacity) + 40;
      const visible = !this.viewport || overlaps(this.viewport, {
        left: place.x - radius, right: place.x + radius, top: place.y - radius, bottom: place.y + radius,
      });
      const label = this.overflowTexts.get(place.id);
      if (label) label.visible = visible;
      return visible;
    });
    const key = `${sim.net.version}|${places.map((p) => {
      const denied = this.placeDeniedAt.get(p.id);
      const age = now - (denied?.at ?? -Infinity);
      return `${p.id}:${p.marking.join(",")}:${!this.game.complete && age < SHAKE_TIME ? `${age}:${denied!.color}` : ""}`;
    }).join("|")}`;
    if (this.placeDrawKey === key) return;
    this.placeDrawKey = key;
    const g = this.placeLayer.clear();
    this.ghostPlaceLayer.clear();
    for (const p of places) {
      const radius = placeRadius(p.capacity);
      if (p.ghost) {
        this.ghostPlaceLayer.circle(p.x, p.y, radius).fill(THEME.placeFill).stroke({ width: 5, color: THEME.ink });
        continue;
      }
      const denied = this.placeDeniedAt.get(p.id);
      const shakeT = this.game.complete ? Infinity : now - (denied?.at ?? -Infinity);
      const x = p.x + (shakeT < SHAKE_TIME ? Math.sin(shakeT * 60) * 5 * (1 - shakeT / SHAKE_TIME) : 0);
      g.circle(x, p.y, radius)
        .fill(THEME.placeFill)
        .stroke({ width: 5, color: shakeT < SHAKE_TIME ? denied!.color : THEME.ink });

      const colors = p.marking;
      const slots = tokenSlots(p.capacity);
      colors.slice(0, slots.length).forEach((c, i) => {
        const s = slots[i];
        const r = STORED_TOKEN_RADIUS;
        g.roundRect(x + s.x - r, p.y + s.y - r, r * 2, r * 2, 1)
          .fill(TOKEN_COLORS[c]).stroke({ width: 2, color: 0xffffff });
      });
      const extra = colors.length - slots.length;
      const label = this.overflowTexts.get(p.id);
      if (label) label.text = extra > 0 ? `+${extra}` : "";
    }
  }

  private drawTransition(n: TransitionNode, now: number, dt: number): void {
    const { t, gfx: g } = n;
    const sim = this.game.sim;
    const goals = t.kind === "sink" ? this.game.goalsFor(t.id) : [];
    const spawnedAt = this.game.spawnedAt.get(t.id);
    const effect = this.firingEffects.get(t.id);
    const enabled = t.kind === "normal" && sim.isEnabled(t.id);
    const stable = !t.ghost && !this.game.resolved.has(t.id) && !this.game.failed.has(t.id) && !this.game.exhausted.has(t.id)
      && (spawnedAt === undefined || now - spawnedAt >= APPEAR_TIME)
      && (this.game.complete || now - n.deniedAt >= SHAKE_TIME)
      && (this.game.complete || !effect || now - Math.max(effect.attraction, effect.emission) >= FLASH_TIME)
      && !(this.game.countdownProgress(t.id) ?? 0)
      && (t.kind !== "normal" || !enabled || this.game.complete);
    const key = stable ? `${t.supply}:${sim.autoProgress(t.id)}:${this.game.autoUpgradeLevel(t.id)}:${enabled}:${
      this.game.epoch >= STARTER_SOURCE_LIMIT_EPOCH}:${goals.map((goal) => `${goal.color}:${goal.count}:${goal.delivered}`).join("|")}` : undefined;
    if (key !== undefined && n.staticKey === key
      && [...n.balance.values()].every((token) => token.elapsed >= BALANCE_TWEEN_TIME)) return;
    n.staticKey = key;
    g.clear();
    const entering = spawnedAt === undefined ? 1 : Math.max(0, Math.min(1, (now - spawnedAt) / APPEAR_TIME));
    const gone = t.ghost && (this.game.exhausted.has(t.id) || this.game.failed.has(t.id));
    n.container.alpha = gone ? 0 : (t.ghost ? GHOST_ALPHA : entering);
    n.container.scale.set(0.75 + 0.25 * (1 - (1 - entering) ** 3));

    // Effects are timed by the simulation clock, which stops once the level is won.
    const frozen = this.game.complete;
    const shakeT = frozen ? Infinity : now - n.deniedAt;
    const shake = shakeT < SHAKE_TIME ? Math.sin(shakeT * 60) * 5 * (1 - shakeT / SHAKE_TIME) : 0;
    n.container.position.set(t.x + shake, t.y);

    const { portrait, bar: { w, h } } = this.layouts.get(t.id)!;
    for (const phase of ["attraction", "emission"] as const) {
      const age = frozen ? Infinity : now - (effect?.[phase] ?? -Infinity);
      if (age < 0 || age >= FLASH_TIME) continue;
      const k = age / FLASH_TIME;
      const margin = 6 + 14 * (phase === "attraction" ? 1 - k : k);
      g.roundRect(-w / 2 - margin, -h / 2 - margin, w + margin * 2, h + margin * 2, 10)
        .stroke({ width: 3, color: THEME.ink, alpha: 1 - k });
    }

    if (t.kind === "normal" && enabled && !t.ghost) {
      const pulse = 0.5 + 0.5 * Math.sin(now * 5);
      g.roundRect(-w / 2 - 5, -h / 2 - 5, w + 10, h + 10, 9).fill({ color: THEME.enabledGlow, alpha: 0.12 + pulse * 0.12 });
    }

    let fill: number = THEME.ink;
    if (t.kind === "normal") fill = enabled ? THEME.ink : THEME.muted;
    if (t.kind === "source") {
      const first = sim.net.outputs(t.id)[0]?.color ?? t.open?.find((port) => port.dir === "out")?.color;
      fill = t.supply === 0 ? THEME.muted : first ? TOKEN_COLORS[first] : THEME.ink;
      if (t.supply !== undefined) this.drawSupply(n, fill, dt);
      if (this.game.epoch >= STARTER_SOURCE_LIMIT_EPOCH && t === this.game.starterSource && t.supply !== undefined && t.supply > 0) {
        const x = portrait ? w / 2 + 16 : 0;
        const y = portrait ? 0 : -h / 2 - 16;
        g.moveTo(x, y - 7).lineTo(x, y + 3).stroke({ width: 3, color: THEME.buildInvalid, cap: "round" });
        g.circle(x, y + 8, 1.8).fill(THEME.buildInvalid);
      }
    }
    if (t.kind === "sink") fill = 0xffffff;

    // Timed transitions fill up (from the bottom; from the left in portrait) until they fire.
    const prog = t.kind === "sink" || t.supply === 0 ? undefined : sim.autoProgress(t.id);
    if (prog === undefined) {
      g.roundRect(-w / 2, -h / 2, w, h, 6).fill(fill);
    } else {
      g.roundRect(-w / 2, -h / 2, w, h, 6).fill({ color: fill, alpha: 0.22 });
      if (prog > 0) {
        const r = (len: number) => Math.min(6, len / 2);
        if (portrait) g.roundRect(-w / 2, -h / 2, w * prog, h, r(w * prog)).fill(fill);
        else g.roundRect(-w / 2, h / 2 - h * prog, w, h * prog, r(h * prog)).fill(fill);
      }
      g.roundRect(-w / 2, -h / 2, w, h, 6).stroke({ width: 3, color: fill });
    }
    if (t.kind === "sink") this.drawSinkOutline(g, w, h, goals.map((goal) => TOKEN_COLORS[goal.color]));
    if (shakeT < SHAKE_TIME) g.roundRect(-w / 2, -h / 2, w, h, 6).stroke({ width: 3, color: n.deniedColor });

    const upgrades = this.game.autoUpgradeLevel(t.id);
    const spacing = Math.min(7, ((portrait ? w : h) - 12) / Math.max(1, upgrades - 1));
    const thickness = Math.min(3, spacing * 0.6);
    for (let i = 0; i < upgrades; i++) {
      const along = (i - (upgrades - 1) / 2) * spacing;
      const [x, y, width, height] = portrait
        ? [along - thickness / 2, -6, thickness, 12]
        : [-6, along - thickness / 2, 12, thickness];
      g.roundRect(x, y, width, height, 1).fill(0xffffff).stroke({ width: 1, color: THEME.ink });
    }

    const failedAt = this.game.failed.get(t.id);
    const exhaustedAt = this.game.exhausted.get(t.id);
    const countdown = this.game.countdownProgress(t.id);
    if (countdown !== undefined && countdown > 0) {
      const radius = Math.max(w, h) / 2 + 11;
      if (countdown >= 1) g.circle(0, 0, radius);
      else g.moveTo(0, -radius).arc(0, 0, radius, -Math.PI / 2, -Math.PI / 2 + countdown * Math.PI * 2);
      g.stroke({ width: 4, color: t.kind === "source" ? THEME.ink : THEME.warn, cap: "round" });
    }
    if (failedAt !== undefined) this.drawResolved(n, now, failedAt, true);
    else if (exhaustedAt !== undefined) this.drawResolved(n, now, exhaustedAt);
    else if (t.kind === "sink") this.drawGoal(n, now, dt, goals);
  }

  private drawSinkOutline(g: Graphics, w: number, h: number, colors: number[]): void {
    if (colors.length <= 1) {
      g.roundRect(-w / 2, -h / 2, w, h, 6).stroke({ width: 4, color: colors[0] ?? THEME.ink });
      return;
    }
    const r = 6, left = -w / 2, right = w / 2, top = -h / 2, bottom = h / 2;
    const sides = [
      () => g.moveTo(left + r, top).lineTo(right - r, top).arc(right - r, top + r, r, -Math.PI / 2, 0),
      () => g.moveTo(right, top + r).lineTo(right, bottom - r).arc(right - r, bottom - r, r, 0, Math.PI / 2),
      () => g.moveTo(right - r, bottom).lineTo(left + r, bottom).arc(left + r, bottom - r, r, Math.PI / 2, Math.PI),
      () => g.moveTo(left, bottom - r).lineTo(left, top + r).arc(left + r, top + r, r, Math.PI, Math.PI * 1.5),
    ];
    sides.forEach((side, index) => {
      side().stroke({ width: 4, color: colors[Math.floor(index * colors.length / sides.length)] });
    });
  }

  /** One box per remaining firing, stacked upstream of a source. */
  private drawSupply(n: TransitionNode, color: number, dt: number): void {
    const supply = n.t.supply!;
    this.drawBalance(n, Array.from({ length: supply }, (_, i) => ({ key: String(i), color })), -1, 3.2, true, dt);
  }

  private drawBalance(n: TransitionNode, tokens: BalanceToken[], preferred: -1 | 1, radius: number, filled: boolean, dt: number): void {
    const side = this.clearSide(n.t, preferred);
    const grouped = tokens.some((token) => token.group !== undefined);
    const count = grouped ? new Set(tokens.map((token) => token.group)).size : tokens.length;
    const active = new Set(tokens.map((token) => token.key));
    for (const key of n.balance.keys()) if (!active.has(key)) n.balance.delete(key);
    tokens.forEach((token, i) => {
      const position = this.endpointCirclePosition(n.t, token.group ?? i, count, side, grouped ? 22 : 19);
      const target = { x: position.x + (token.offset?.x ?? 0), y: position.y + (token.offset?.y ?? 0) };
      let dot = n.balance.get(token.key);
      if (!dot) {
        dot = { position: target, from: target, target, elapsed: BALANCE_TWEEN_TIME };
        n.balance.set(token.key, dot);
      } else if (dot.target.x !== target.x || dot.target.y !== target.y) {
        dot.from = dot.position;
        dot.target = target;
        dot.elapsed = 0;
      }
      dot.elapsed = Math.min(BALANCE_TWEEN_TIME, dot.elapsed + dt);
      const ease = 1 - (1 - dot.elapsed / BALANCE_TWEEN_TIME) ** 3;
      dot.position = lerp(dot.from, dot.target, ease);
      n.gfx.roundRect(dot.position.x - radius, dot.position.y - radius, radius * 2, radius * 2, 0.8)
        .fill(filled ? token.color : THEME.background);
      if (!filled) n.gfx.stroke({ width: 2.5, color: token.color });
    });
  }

  private endpointCirclePosition(t: Transition, index: number, count: number, side: -1 | 1, gap = 19): Pt {
    const perLine = 5;
    const line = Math.floor(index / perLine);
    const inLine = Math.min(perLine, count - line * perLine);
    const across = ((index % perLine) - (inLine - 1) / 2) * gap;
    const { portrait, bar } = this.layouts.get(t.id)!;
    const along = side * ((portrait ? bar.h : bar.w) / 2 + 21 + line * gap);
    return portrait ? { x: across, y: along } : { x: along, y: across };
  }

  private drawBuildPreview(build: NonNullable<Overlay["build"]>, position: Pt, invalid: boolean, existingPlace?: string): void {
    const net = this.game.sim.net;
    const g = this.buildPreview;
    const ports = [build.connection, build.bridgeTo]
      .filter((port): port is NonNullable<typeof port> => port !== undefined)
      .filter((port, index, all) => all.findIndex((other) => other.tid === port.tid && other.index === port.index) === index);
    const transitions = [...new Set(ports.map((port) => port.tid))].flatMap((id) => {
      const t = net.transitions.get(id);
      return t ? [t] : [];
    });
    const arcs = transitions.flatMap((t) => net.arcsOf(t.id));
    const placeIds = new Set(arcs.map((arc) => net.places.has(arc.from) ? arc.from : arc.to));
    if (build.fromPlace) placeIds.add(build.fromPlace);
    if (existingPlace) placeIds.add(existingPlace);
    const places = [...placeIds].flatMap((id) => {
      const p = net.places.get(id);
      return p ? [p] : [];
    });
    const proposed = new Net({ places, transitions, arcs });
    const newArcs: Arc[] = [];
    const color = invalid ? THEME.buildInvalid : THEME.ink;
    const blinkInvalid = invalid && Math.floor(this.game.sim.time * 3) % 2 === 0;
    if (build.kind === "place") {
      const id = existingPlace ?? proposed.freshId("previewPlace");
      if (!existingPlace) proposed.addPlace({ id, ...position, capacity: build.capacity ?? 1, marking: [] });
      for (const port of ports.sort((a, b) => b.index - a.index)) {
        const t = proposed.transitions.get(port.tid);
        if (t && !t.ghost && t.open?.[port.index]) newArcs.push(proposed.connect(t.id, port.index, id));
      }
      if (!existingPlace) {
        g.circle(position.x, position.y, placeRadius(build.capacity ?? 1))
          .fill(THEME.placeFill).stroke({ width: 5, color });
      }
    } else {
      const id = proposed.freshId("previewTransition");
      proposed.addTransition({ id, ...position, kind: "normal", open: build.ports ?? [] });
      const t = proposed.transitions.get(id)!;
      const input = t.open!.findIndex((port) => port.dir === "in");
      if (build.fromPlace && proposed.places.has(build.fromPlace) && input !== -1) {
        newArcs.push(proposed.connect(id, input, build.fromPlace));
      }
      const layout = transitionLayout(proposed, t, this.game.portrait);
      const { w, h } = layout.bar;
      g.roundRect(position.x - w / 2, position.y - h / 2, w, h, 6).fill(color);
      for (const stub of layout.stubs) this.drawStub(g, stub, this.previewLabels, blinkInvalid ? THEME.buildInvalid : undefined);
    }
    for (const arc of newArcs) {
      const tid = proposed.transitions.has(arc.from) ? arc.from : arc.to;
      const route = transitionLayout(proposed, proposed.transitions.get(tid)!, this.game.portrait).routes.get(arc.id)!;
      const pts = outsidePlace(route.pts, placeRadius(proposed.places.get(route.placeId)!.capacity));
      const label = this.drawArrow(g, route.fromPlace ? pts : pts.reverse(),
        blinkInvalid ? THEME.buildInvalid : arc.color ? TOKEN_COLORS[arc.color] : THEME.ink, arcCount(arc));
      if (label) this.previewLabels.addChild(label);
    }
  }

  /** Build range, preview, highlights of the active brush's targets and denied-tap ripples. */
  private drawOverlay(now: number, hover?: Pick): void {
    const g = this.overlayLayer.clear();
    this.focusArcLayer.clear();
    this.buildPreview.clear();
    for (const label of this.previewLabels.removeChildren()) label.destroy();
    const net = this.game.sim.net;
    const o = this.overlay;
    const pulse = 0.5 + 0.5 * Math.sin(now * 6);
    if (o.bombPreview && o.pointer && !this.game.complete) {
      const { x, y } = o.pointer;
      const valid = this.game.canPlaceBomb(x, y);
      g.circle(x, y, this.game.bombRadius).fill({ color: THEME.removal, alpha: 0.07 })
        .stroke({ width: 2, color: THEME.removal, alpha: 0.65 });
      drawBomb(this.buildPreview, x, y, 0.8, valid ? THEME.ink : THEME.removal);
    }
    const selectedTransition = o.selected && net.transitions.get(o.selected.tid);
    const selectedPlace = o.selectedPlace && net.places.get(o.selectedPlace);
    const connectionOrigin = selectedTransition && !selectedTransition.ghost && selectedTransition.open?.[o.selected!.index]
      ? selectedTransition
      : selectedPlace && !selectedPlace.ghost ? selectedPlace : undefined;
    if (connectionOrigin && !this.game.complete) {
      g.circle(connectionOrigin.x, connectionOrigin.y, this.game.connectionRange(connectionOrigin)).stroke({ width: 3, color: THEME.arc, alpha: 0.7 });
    }

    if (o.connection) {
      const { pid, ...connection } = o.connection;
      const place = net.places.get(pid);
      if (place && !place.ghost && net.transitions.get(connection.tid)?.open?.[connection.index]) {
        this.drawBuildPreview({ kind: "place", connection }, place,
          !this.game.connect(connection.tid, connection.index, pid, false), pid);
      }
    } else if (o.build) {
      if (o.pointer && (hover?.kind === "empty" || o.build.position)) {
        const { x, y } = o.build.position ?? o.pointer;
        if (!connectionOrigin) g.circle(x, y, o.build.kind === "transition" ? this.game.connectionRange()
          : connectionRange({ x, y, capacity: o.build.capacity ?? 1 })).stroke({ width: 3, color: THEME.arc, alpha: 0.7 });
        const connection = o.build.connection;
        const invalid = this.game.placementIssue(o.build.kind, x, y)
          || (o.build.canPlace && !o.build.canPlace(x, y))
          || (connection && !this.game.canConnectAt(connection.tid, connection.index, x, y));
        this.drawBuildPreview(o.build, { x, y }, !!invalid);
      }
    }

    const ring = (pick: Pick, color: number, alpha: number, width: number) => {
      if (pick.kind === "bomb") {
        const bomb = this.game.bombs.get(pick.id)!;
        g.circle(bomb.x, bomb.y, 26).stroke({ width, color, alpha });
      } else if (pick.kind === "transition") {
        const t = net.transitions.get(pick.id)!;
        const { w, h } = this.layouts.get(t.id)!.bar;
        g.roundRect(t.x - w / 2 - 9, t.y - h / 2 - 9, w + 18, h + 18, 12).stroke({ width, color, alpha });
      } else if (pick.kind === "place") {
        const p = net.places.get(pick.id)!;
        g.circle(p.x, p.y, placeRadius(p.capacity) + 10).stroke({ width, color, alpha });
      } else if (pick.kind === "arc") {
        const pts = this.visibleRoute(net.arcs.get(pick.id)!);
        g.moveTo(pts[0].x, pts[0].y);
        for (const q of pts.slice(1)) g.lineTo(q.x, q.y);
        g.stroke({ width: width + 6, color, alpha: alpha * 0.6, cap: "round", join: "round" });
      } else if (pick.kind === "port") {
        const s = this.stubs.find((x) => x.tid === pick.tid && x.index === pick.index);
        if (s) this.dashedCircle(g, s.plug, PLUG_RADIUS + 4, color, width, alpha);
      }
    };

    const focusedPick = o.pressed ?? hover;
    if ((o.capacityPreview || o.build?.kind === "transition") && focusedPick?.kind === "place"
      && !this.game.complete && !this.game.paused) {
      const place = net.places.get(focusedPick.id);
      if (place && !place.ghost) {
        const level = placeLevel(place.capacity);
        const last = o.capacityPreview ? PLACE_CAPACITIES.length - 1 : level;
        for (let next = level; next <= last; next++) {
          const current = next === level;
          const radius = connectionRange({ ...place, capacity: PLACE_CAPACITIES[next] });
          const color = current ? THEME.ink : THEME.arc;
          g.circle(place.x, place.y, radius).stroke({ width: current ? 3 : 2, color,
            alpha: current ? 0.85 : next === level + 1 ? 0.8 : 0.45 });
        }
      }
    }
    const focused = !this.game.complete && (focusedPick?.kind === "place" || focusedPick?.kind === "transition"
      ? focusedPick.id : focusedPick?.kind === "port" ? focusedPick.tid : (selectedPlace && selectedPlace.id) || selectedTransition?.id);
    const focusedNode = focused && (net.places.get(focused) ?? net.transitions.get(focused));
    if (focusedNode && !focusedNode.ghost
      && !(o.suppressTransitionConnections && net.transitions.has(focusedNode.id))) {
      const pick: Pick = { kind: net.places.has(focusedNode.id) ? "place" : "transition", id: focusedNode.id };
      ring(pick, o.removing && o.target?.(pick) ? THEME.removalGlow : THEME.ink, 0.85, 4);
      const endpoints = new Set<string>();
      for (const arc of net.arcsOf(focusedNode.id)) {
        if (arc.ghost) continue;
        const other = arc.from === focusedNode.id ? arc.to : arc.from;
        const node = net.places.get(other) ?? net.transitions.get(other);
        if (!node || node.ghost) continue;
        const color = arc.color ? TOKEN_COLORS[arc.color] : THEME.ink;
        const pts = this.visibleRoute(arc);
        this.strokeArc(this.focusArcLayer, pts, THEME.background, 12, false);
        this.strokeArc(this.focusArcLayer, pts, color, 7, false);
        if (!endpoints.has(other)) {
          ring({ kind: net.places.has(other) ? "place" : "transition", id: other }, color, 0.8, 4);
          endpoints.add(other);
        }
      }
    }

    if (o.target || (o.previewTarget && o.pointer && hover?.kind === "empty")) {
      const candidates: Pick[] = [
        ...[...this.game.bombs.values()].map((bomb): Pick => ({ kind: "bomb", id: bomb.id })),
        ...net.liveNodes().map((n): Pick => (net.places.has(n.id) ? { kind: "place", id: n.id } : { kind: "transition", id: n.id })),
        ...this.stubs.map((s): Pick => ({ kind: "port", tid: s.tid, index: s.index })),
      ];
      for (const c of candidates) {
        if (o.target?.(c) || (o.previewTarget && o.pointer && hover?.kind === "empty" && o.previewTarget(c, o.pointer))) {
          ring(c, o.removing ? THEME.removalGlow : THEME.enabledGlow, 0.2 + 0.35 * pulse, 3 + pulse);
        }
      }
    }
    if (hover && hover.kind !== "empty" && (o.removing ? o.target?.(hover) : o.hoverAction?.(hover))) {
      ring(hover, o.removing ? THEME.removalGlow : THEME.ink, 0.5 + 0.35 * pulse, 4 + pulse);
    }
    if (o.removing && o.pressed && o.target?.(o.pressed)) {
      ring(o.pressed, THEME.removalGlow, 0.9, 8);
    }

    if (selectedPlace && !selectedPlace.ghost) {
      g.circle(selectedPlace.x, selectedPlace.y, placeRadius(selectedPlace.capacity) + 10 + 3 * pulse)
        .stroke({ width: 3, color: THEME.ink, alpha: 0.65 + 0.25 * pulse });
      if (o.pointer && this.buildPreview.context.instructions.length === 0) {
        g.moveTo(selectedPlace.x, selectedPlace.y).lineTo(o.pointer.x, o.pointer.y)
          .stroke({ width: 3, color: THEME.ink, alpha: 0.35, cap: "round" });
      }
    }

    // Keep the selected port clear, but dim connectors that cannot accept the current wiring.
    for (const s of this.stubs) {
      const selected = o.selected?.tid === s.tid && o.selected.index === s.index;
      const disabled = (selectedPlace || (selectedTransition && !selected && this.game.level.tools?.place))
        && !o.target?.({ kind: "port", tid: s.tid, index: s.index });
      const mode = disabled ? "disabled" : selected ? "selected" : "normal";
      const glow = this.portGlows.get(`${s.tid}:${s.index}`)!;
      if (glow.mode !== mode) {
        glow.mode = mode;
        glow.gfx.clear();
        if (mode === "disabled") glow.gfx.circle(0, 0, PLUG_RADIUS + 2).fill(THEME.background);
        this.dashedCircle(glow.gfx, { x: 0, y: 0 },
          mode === "disabled" ? PLUG_RADIUS : mode === "selected" ? PLUG_RADIUS + 5 : PLUG_RADIUS + 1.5,
          mode === "disabled" ? THEME.muted : THEME.ink, mode === "normal" ? 1.5 : 2);
      }
      const radius = mode === "disabled" ? PLUG_RADIUS : mode === "selected" ? PLUG_RADIUS + 4 + 2 * pulse : PLUG_RADIUS + 1 + pulse;
      const base = mode === "disabled" ? PLUG_RADIUS : mode === "selected" ? PLUG_RADIUS + 5 : PLUG_RADIUS + 1.5;
      glow.gfx.scale.set(radius / base);
      glow.gfx.alpha = mode === "normal" ? 0.25 : mode === "selected" ? 0.9 : 1;
      if (disabled) continue;
      if (selected && o.pointer && this.buildPreview.context.instructions.length === 0) {
        g.moveTo(s.plug.x, s.plug.y).lineTo(o.pointer.x, o.pointer.y).stroke({ width: 3, color: THEME.ink, alpha: 0.35, cap: "round" });
      }
    }

    this.ripples = this.ripples.filter((r) => now - r.at < SHAKE_TIME * 1.5 && now >= r.at);
    for (const r of this.ripples) {
      const k = (now - r.at) / (SHAKE_TIME * 1.5);
      g.circle(r.x, r.y, 10 + k * 26).stroke({ width: 3, color: r.color, alpha: 1 - k });
    }
  }

  private dashedCircle(g: Graphics, center: Pt, radius: number, color: number, width: number, alpha = 1): void {
    for (let i = 0; i < 4; i++) {
      const start = i * Math.PI / 2;
      g.moveTo(center.x + Math.cos(start) * radius, center.y + Math.sin(start) * radius)
        .arc(center.x, center.y, radius, start, start + Math.PI / 3);
    }

    g.stroke({ width, color, alpha });
  }

  private drawBombs(): void {
    const g = this.bombLayer.clear();
    const now = this.game.sim.time;
    for (const [id, label] of this.bombLabels) {
      if (!this.game.bombs.has(id)) {
        label.destroy();
        this.bombLabels.delete(id);
      }
    }
    for (const bomb of this.game.bombs.values()) {
      const radius = this.game.bombRadius;
      const visible = !this.viewport || overlaps(this.viewport, {
        left: bomb.x - radius, right: bomb.x + radius, top: bomb.y - radius, bottom: bomb.y + radius,
      });
      let label = this.bombLabels.get(bomb.id);
      if (!label) {
        label = new Text({ text: "", style: { fontFamily: THEME.font, fontSize: 12, fill: THEME.removal } });
        label.anchor.set(0.5, 0);
        this.bombContainer.addChild(label);
        this.bombLabels.set(bomb.id, label);
      }
      label.visible = visible;
      if (!visible) continue;
      label.text = String(Math.max(0, Math.ceil(bomb.deadline - now)));
      label.position.set(bomb.x, bomb.y + 29);
      g.circle(bomb.x, bomb.y, radius).fill({ color: THEME.removal, alpha: 0.035 })
        .stroke({ width: 2, color: THEME.removal, alpha: 0.4 });
      const remaining = Math.max(0, Math.min(1, (bomb.deadline - now) / (bomb.deadline - bomb.placedAt)));
      if (remaining > 0) g.moveTo(bomb.x, bomb.y - 24)
        .arc(bomb.x, bomb.y, 24, -Math.PI / 2, -Math.PI / 2 + remaining * Math.PI * 2)
        .stroke({ width: 3, color: THEME.removal, alpha: 0.9 });
      drawBomb(g, bomb.x, bomb.y, 0.8, bomb.catastrophe ? THEME.removal : THEME.ink);
    }
    for (const explosion of this.game.explosions) {
      const age = now - explosion.at;
      for (let wave = 0; wave < 3; wave++) {
        const progress = (age - wave * 0.12) / (EXPLOSION_TIME - 0.24);
        if (progress < 0 || progress >= 1) continue;
        for (let segment = 0; segment <= 48; segment++) {
          const angle = segment * Math.PI / 24;
          const radius = this.game.bombRadius * (0.08 + progress)
            + Math.sin(now * 65 + angle * 7 + wave) * 4 * (1 - progress);
          const x = explosion.x + Math.cos(angle) * radius;
          const y = explosion.y + Math.sin(angle) * radius;
          if (segment === 0) g.moveTo(x, y);
          else g.lineTo(x, y);
        }
        g.stroke({ width: 5 * (1 - progress) + 1, color: THEME.removal, alpha: 0.65 * (1 - progress) });
      }
    }
  }

  /** Grouped colored goals, an infinity marker for open-ended sinks, or a check mark once resolved. */
  private drawGoal(n: TransitionNode, now: number, dt: number, goals: GoalStatus[]): void {
    const resolvedAt = this.game.resolved.get(n.t.id);
    if (resolvedAt !== undefined) {
      this.drawResolved(n, now, resolvedAt);
      return;
    }
    const infinite = goals.some((goal) => !Number.isFinite(goal.count));
    const remaining = goals.map((goal) => this.game.remainingGoalOrdinals(goal));
    const inputs = [
      ...this.game.sim.net.inputs(n.t.id),
      ...(n.t.open ?? []).filter((port) => port.dir === "in"),
    ];
    const weights = goals.map((goal) => Math.max(1, inputs
      .filter((input) => !input.color || input.color === goal.color)
      .reduce((sum, input) => sum + arcCount(input), 0)));
    const groupSize = weights.reduce((sum, weight) => sum + weight, 0);
    const wanted: BalanceToken[] = [];
    if (groupSize > 1 || infinite) {
      const count = infinite ? 1 : Math.max(0, ...remaining.map((ordinals) => ordinals.length));
      for (let i = 0; i < count; i++) {
        let groupIndex = 0;
        const columns = groupSize <= 2 ? groupSize : Math.ceil(Math.sqrt(groupSize));
        const rows = Math.ceil(groupSize / columns);
        goals.forEach((goal, index) => {
          for (let slot = 0; slot < weights[index]; slot++, groupIndex++) {
            if (!infinite && i >= remaining[index].length) continue;
            const key = infinite ? `infinite:${index}` : `${index}:${remaining[index][i]}`;
            wanted.push({
              key: slot ? `${key}:${slot}` : key,
              color: TOKEN_COLORS[goal.color], group: i,
              offset: { x: ((groupIndex % columns) - (columns - 1) / 2) * 5,
                y: (Math.floor(groupIndex / columns) - (rows - 1) / 2) * 5 },
            });
          }
        });
      }
    } else {
      goals.forEach((goal, index) => {
        for (const ordinal of remaining[index]) wanted.push({ key: `${index}:${ordinal}`, color: TOKEN_COLORS[goal.color] });
      });
    }
    this.drawBalance(n, wanted, 1, 7, false, dt);
    if (infinite) {
      const point = this.endpointCirclePosition(n.t, 0, 1, this.clearSide(n.t, 1));
      const { portrait } = this.layouts.get(n.t.id)!;
      const x = point.x + (portrait ? 26 : 0);
      const y = point.y + (portrait ? 0 : 26);
      goals.forEach((goal, index) => {
        const offset = (index - (goals.length - 1) / 2) * 2.5;
        n.gfx.moveTo(x, y + offset)
          .bezierCurveTo(x - 16, y - 18 + offset, x - 16, y + 18 + offset, x, y + offset)
          .bezierCurveTo(x + 16, y - 18 + offset, x + 16, y + 18 + offset, x, y + offset)
          .stroke({ width: 2.5, color: TOKEN_COLORS[goal.color] });
      });
    }
  }

  private drawResolved(n: TransitionNode, now: number, at: number, failed = false): void {
    const k = (now - at) / RESOLVED_LINGER;
    const fade = k < 0.6 ? 1 : Math.max(0, 1 - (k - 0.6) / 0.4);
    n.container.alpha *= fade;
    n.container.scale.set(n.container.scale.x * (0.75 + 0.25 * fade));
    const s = 1 + 0.3 * Math.max(0, 1 - k * 4);
    n.gfx.circle(0, 0, 20 * s).fill(failed ? THEME.removal : THEME.ink);
    if (failed) {
      n.gfx.moveTo(-7 * s, -7 * s).lineTo(7 * s, 7 * s)
        .moveTo(-7 * s, 7 * s).lineTo(7 * s, -7 * s);
    } else {
      n.gfx.moveTo(-9 * s, 0).lineTo(-3 * s, 7 * s).lineTo(10 * s, -7 * s);
    }
    n.gfx.stroke({ width: 4, color: 0xffffff, cap: "round", join: "round" });
  }

  private drawInFlight(): void {
    this.tokenLayer.clear();
    this.xrayTokenLayer.clear();
    const net = this.game.sim.net;
    const gap = TOKEN_RADIUS * 2 + 3;
    const activeFirings = new Set(this.game.sim.inFlight.map((token) => token.firingId));
    for (const id of this.sourceOrigins.keys()) if (!activeFirings.has(id)) this.sourceOrigins.delete(id);
    for (const tok of this.game.sim.inFlight) {
      const route = this.routes.get(tok.arcId);
      if (!route) continue;
      const arc = net.arcs.get(tok.arcId)!;
      const transition = net.transitions.get(route.fromPlace ? arc.to : arc.from);
      const node = transition && this.transitions.get(transition.id);
      const place = net.places.get(route.placeId)!;
      // Tokens moved along the same arc by one firing travel side by side.
      const off = (tok.slot - (tok.batch - 1) / 2) * gap * (route.fromPlace ? 1 : -1);
      let lanes = this.tokenLanes.get(tok.arcId);
      if (!lanes) {
        lanes = new Map();
        this.tokenLanes.set(tok.arcId, lanes);
      }
      let geometry = lanes.get(off);
      if (!geometry) {
        const routeLen = polylineLength(route.pts);
        const points = offsetPolyline(subpath(route.pts, Math.min(placeRadius(place.capacity) + 16, routeLen / 2)), off);
        geometry = { points, length: polylineLength(points) };
        lanes.set(off, geometry);
      }
      const lane = geometry.points;
      // The token leaves from (or lands in) the slot it vacates (or will fill) inside the place.
      const slot = tokenSlots(place.capacity)[place.marking.length + tok.slot] ?? { x: 0, y: 0 };
      const home: Pt = { x: place.x + slot.x, y: place.y + slot.y };
      const hopStart = lane[0];
      const hopLen = Math.hypot(hopStart.x - home.x, hopStart.y - home.y);
      const laneLen = geometry.length;
      const laneEnd = lane[lane.length - 1];
      let endpoint: Pt | undefined;
      if (node && transition?.kind === "source" && tok.sourceSupplyBefore !== undefined) {
        const local = this.sourceOrigins.get(tok.firingId)
          ?? this.endpointCirclePosition(transition, tok.sourceSupplyBefore - 1, tok.sourceSupplyBefore, this.clearSide(transition, -1));
        endpoint = { x: node.container.x + local.x * node.container.scale.x, y: node.container.y + local.y * node.container.scale.y };
      } else if (node && transition?.kind === "sink" && tok.goalOrdinal !== undefined
        && !this.game.resolved.has(transition.id) && !this.game.failed.has(transition.id)) {
        const goals = this.game.goalsFor(transition.id);
        const index = goals.findIndex((goal) => goal.color === tok.color);
        if (index >= 0) {
          const base = Number.isFinite(goals[index].count) ? `${index}:${tok.goalOrdinal}` : `infinite:${index}`;
          const key = tok.goalSlot ? `${base}:${tok.goalSlot}` : base;
          const local = node.balance.get(key)?.position;
          if (local) endpoint = { x: node.container.x + local.x * node.container.scale.x, y: node.container.y + local.y * node.container.scale.y };
        }
      }
      const endpointLen = endpoint ? Math.hypot(endpoint.x - laneEnd.x, endpoint.y - laneEnd.y) : 0;
      // Distance travelled, measured from the place end.
      const total = hopLen + laneLen + endpointLen;
      const d = (route.fromPlace ? tok.progress : 1 - tok.progress) * total;

      let p: Pt;
      let lift = 0;
      if (d < hopLen) {
        const u = d / hopLen;
        p = lerp(home, hopStart, u);
        lift = Math.sin(Math.PI * u);
      } else if (d <= hopLen + laneLen || !endpoint || endpointLen === 0) {
        p = pointAt(lane, d - hopLen);
      } else {
        const u = (d - hopLen - laneLen) / endpointLen;
        p = lerp(laneEnd, endpoint, u);
        lift = Math.sin(Math.PI * u);
      }
      const r = TOKEN_RADIUS + 1;
      const up = lift * HOP_HEIGHT;
      const size = r * (1 + 0.25 * lift);
      if (this.viewport && !overlaps(this.viewport, {
        left: p.x - size - 2, right: p.x + size + 2,
        top: p.y - up - size - 2, bottom: p.y + size + 2,
      })) continue;
      let occluded = false;
      for (const id of this.xrayOccluders.get(tok.arcId) ?? []) {
        const place = net.places.get(id);
        if (place) occluded = Math.hypot(p.x - place.x, p.y - up - place.y) <= placeRadius(place.capacity) + 2.5;
        else {
          const transition = net.transitions.get(id)!;
          const { w, h } = this.layouts.get(id)!.bar;
          occluded = Math.abs(p.x - transition.x) <= w / 2 + 1.5 && Math.abs(p.y - up - transition.y) <= h / 2 + 1.5;
        }
        if (occluded) break;
      }
      const g = occluded ? this.xrayTokenLayer : this.tokenLayer;
      if (lift > 0) g.ellipse(p.x, p.y, r * (1 - 0.3 * lift), r * 0.45 * (1 - 0.3 * lift)).fill({ color: THEME.ink, alpha: 0.18 });
      // Up is towards the top of the screen in both orientations.
      g.roundRect(p.x - size, p.y - up - size, size * 2, size * 2, 1.5)
        .fill(TOKEN_COLORS[tok.color])
        .stroke({ width: 2, color: 0xffffff });
    }
  }
}
