/**
 * 2D 世界相机：连续缩放/平移 + 对数缩放补间飞行 + 可选帧率无关阻尼（freeze 安全）。
 * 纯 TS，不依赖 Pixi，可单测。
 *
 * 坐标约定：世界坐标以相机目标点 (x, y) 为中心，zoom = 屏幕像素/世界单位。
 * world→screen: sx = (wx - cam.x) * zoom + viewportW / 2
 */

import { createTween, lerp, type EaseFn, type Tween } from '@/engine/tween';

export interface CameraPose {
  x: number;
  y: number;
  zoom: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export interface CameraOptions {
  minZoom?: number;
  maxZoom?: number;
  /** 可选阻尼响应速率（1/s，如 14）；省略或 <= 0 时 `panBy`/`zoomAt` 保持立即生效。 */
  dampingLambda?: number;
  /** 冻结/减弱动效模式（`?freeze=1`）：强制所有飞行与阻尼瞬时落位，确保确定性截图。 */
  frozen?: boolean;
}

interface ZoomAnchor {
  screenX: number;
  screenY: number;
  worldX: number;
  worldY: number;
  viewport: ViewportSize;
}

const DEFAULT_MIN_ZOOM = 0.05;
const DEFAULT_MAX_ZOOM = 40;
const DEFAULT_SMOOTH_LAMBDA = 14;

/** 对数空间缩放插值：视觉缩放速度恒定（例如 zoom 1→16 在中点为 4 而非 8.5）。 */
export function lerpZoomLog(from: number, to: number, t: number): number {
  if (from > 0 && to > 0) {
    if (t <= 0) return from;
    if (t >= 1) return to;
    return from * Math.pow(to / from, t);
  }
  return lerp(from, to, t);
}

export class Camera2D {
  private pose: CameraPose;
  private readonly minZoom: number;
  private readonly maxZoom: number;
  private readonly defaultDampingLambda: number;
  private frozen: boolean;
  private from: CameraPose | null = null;
  private to: CameraPose | null = null;
  private tween: Tween | null = null;
  private targetPose: CameraPose | null = null;
  private activeDampingLambda = 0;
  private zoomAnchor: ZoomAnchor | null = null;

  constructor(initial: CameraPose, options: CameraOptions = {}) {
    this.minZoom = options.minZoom ?? DEFAULT_MIN_ZOOM;
    this.maxZoom = options.maxZoom ?? DEFAULT_MAX_ZOOM;
    this.defaultDampingLambda = Math.max(0, options.dampingLambda ?? 0);
    this.frozen = Boolean(options.frozen);
    this.pose = { ...initial, zoom: this.clampZoom(initial.zoom) };
  }

  get x() {
    return this.pose.x;
  }

  get y() {
    return this.pose.y;
  }

  get zoom() {
    return this.pose.zoom;
  }

  get animating() {
    return (this.tween != null && !this.tween.done) || this.targetPose != null;
  }

  /** 动态切换冻结模式；开启时立刻把进行中的补间/阻尼落位到目标态。 */
  setFrozen(frozen: boolean) {
    this.frozen = frozen;
    if (!frozen) return;
    if (this.tween && this.to) {
      this.applyProgress(1);
    }
    if (this.targetPose) {
      this.pose = { ...this.targetPose };
      this.targetPose = null;
      this.zoomAnchor = null;
    }
  }

  clampZoom(zoom: number) {
    return Math.min(Math.max(zoom, this.minZoom), this.maxZoom);
  }

  worldToScreen(wx: number, wy: number, viewport: ViewportSize) {
    return {
      x: (wx - this.pose.x) * this.pose.zoom + viewport.width / 2,
      y: (wy - this.pose.y) * this.pose.zoom + viewport.height / 2,
    };
  }

  screenToWorld(sx: number, sy: number, viewport: ViewportSize) {
    return {
      x: (sx - viewport.width / 2) / this.pose.zoom + this.pose.x,
      y: (sy - viewport.height / 2) / this.pose.zoom + this.pose.y,
    };
  }

  /** 立即设置位姿并取消进行中的动画与阻尼。 */
  jumpTo(pose: Partial<CameraPose>) {
    this.cancelAnimation();
    this.pose = {
      x: pose.x ?? this.pose.x,
      y: pose.y ?? this.pose.y,
      zoom: this.clampZoom(pose.zoom ?? this.pose.zoom),
    };
  }

  /** 拖拽平移：传入屏幕像素位移（指针移动量）。若构造时启用 `dampingLambda` 且未冻结，则走阻尼平滑。 */
  panBy(dxScreen: number, dyScreen: number) {
    if (this.defaultDampingLambda > 0 && !this.frozen) {
      this.panBySmooth(dxScreen, dyScreen, this.defaultDampingLambda);
      return;
    }
    this.cancelAnimation();
    this.pose = {
      ...this.pose,
      x: this.pose.x - dxScreen / this.pose.zoom,
      y: this.pose.y - dyScreen / this.pose.zoom,
    };
  }

  /** 显式阻尼平移（freeze 下自动退化为瞬时平移）。 */
  panBySmooth(dxScreen: number, dyScreen: number, lambda = this.defaultDampingLambda || DEFAULT_SMOOTH_LAMBDA) {
    if (this.frozen || !(lambda > 0)) {
      this.cancelAnimation();
      this.pose = {
        ...this.pose,
        x: this.pose.x - dxScreen / this.pose.zoom,
        y: this.pose.y - dyScreen / this.pose.zoom,
      };
      return;
    }
    this.cancelFlyTo();
    const base = this.targetPose ?? this.pose;
    this.zoomAnchor = null;
    this.activeDampingLambda = lambda;
    this.targetPose = {
      x: base.x - dxScreen / base.zoom,
      y: base.y - dyScreen / base.zoom,
      zoom: base.zoom,
    };
  }

  /** 以屏幕上某点为锚缩放 factor 倍（保持锚点下的世界点不动）。若启用 `dampingLambda` 且未冻结则走阻尼。 */
  zoomAt(anchorScreenX: number, anchorScreenY: number, factor: number, viewport: ViewportSize) {
    if (this.defaultDampingLambda > 0 && !this.frozen) {
      this.zoomAtSmooth(anchorScreenX, anchorScreenY, factor, viewport, this.defaultDampingLambda);
      return;
    }
    this.cancelAnimation();
    const anchorWorld = this.screenToWorld(anchorScreenX, anchorScreenY, viewport);
    const nextZoom = this.clampZoom(this.pose.zoom * factor);
    this.pose = {
      zoom: nextZoom,
      x: anchorWorld.x - (anchorScreenX - viewport.width / 2) / nextZoom,
      y: anchorWorld.y - (anchorScreenY - viewport.height / 2) / nextZoom,
    };
  }

  /** 显式光标锚定阻尼缩放：每一中间帧锚点下的世界坐标均严格钉在光标处（freeze 下自动瞬时生效）。 */
  zoomAtSmooth(
    anchorScreenX: number,
    anchorScreenY: number,
    factor: number,
    viewport: ViewportSize,
    lambda = this.defaultDampingLambda || DEFAULT_SMOOTH_LAMBDA,
  ) {
    if (this.frozen || !(lambda > 0)) {
      this.cancelAnimation();
      const anchorWorld = this.screenToWorld(anchorScreenX, anchorScreenY, viewport);
      const nextZoom = this.clampZoom(this.pose.zoom * factor);
      this.pose = {
        zoom: nextZoom,
        x: anchorWorld.x - (anchorScreenX - viewport.width / 2) / nextZoom,
        y: anchorWorld.y - (anchorScreenY - viewport.height / 2) / nextZoom,
      };
      return;
    }
    this.cancelFlyTo();
    const base = this.targetPose ?? this.pose;
    const anchorWorld = {
      x: (anchorScreenX - viewport.width / 2) / base.zoom + base.x,
      y: (anchorScreenY - viewport.height / 2) / base.zoom + base.y,
    };
    const nextZoom = this.clampZoom(base.zoom * factor);
    this.activeDampingLambda = lambda;
    this.targetPose = {
      zoom: nextZoom,
      x: anchorWorld.x - (anchorScreenX - viewport.width / 2) / nextZoom,
      y: anchorWorld.y - (anchorScreenY - viewport.height / 2) / nextZoom,
    };
    this.zoomAnchor = {
      screenX: anchorScreenX,
      screenY: anchorScreenY,
      worldX: anchorWorld.x,
      worldY: anchorWorld.y,
      viewport: { ...viewport },
    };
  }

  /** 补间飞行到目标位姿（对数缩放插值；freeze 模式下立即落位）。 */
  flyTo(pose: Partial<CameraPose>, durationMs = 450, ease?: EaseFn) {
    this.cancelDamping();
    this.from = { ...this.pose };
    this.to = {
      x: pose.x ?? this.pose.x,
      y: pose.y ?? this.pose.y,
      zoom: this.clampZoom(pose.zoom ?? this.pose.zoom),
    };
    this.tween = createTween(this.frozen ? 0 : durationMs, ease);
    if (this.tween.done) {
      this.applyProgress(1);
    }
  }

  /** 由外部 ticker 按 dt（ms）驱动；返回当前是否仍在动画或阻尼收敛中。 */
  update(dtMs: number) {
    if (this.tween && !this.tween.done) {
      const t = this.tween.step(dtMs);
      this.applyProgress(t);
      return t < 1;
    }
    if (this.targetPose) {
      if (this.frozen) {
        this.pose = { ...this.targetPose };
        this.cancelDamping();
        return false;
      }
      const dtSec = Math.max(dtMs, 0) / 1000;
      if (dtSec <= 0) return true;
      const alpha = 1 - Math.exp(-this.activeDampingLambda * dtSec);
      const nextZoom = lerpZoomLog(this.pose.zoom, this.targetPose.zoom, alpha);
      let nextX: number;
      let nextY: number;
      if (this.zoomAnchor) {
        // 锚点缩放中途按实时 nextZoom 解算相机中心，确保光标下的世界点 0 像素漂移。
        nextX = this.zoomAnchor.worldX - (this.zoomAnchor.screenX - this.zoomAnchor.viewport.width / 2) / nextZoom;
        nextY = this.zoomAnchor.worldY - (this.zoomAnchor.screenY - this.zoomAnchor.viewport.height / 2) / nextZoom;
      } else {
        nextX = lerp(this.pose.x, this.targetPose.x, alpha);
        nextY = lerp(this.pose.y, this.targetPose.y, alpha);
      }
      const settled = Math.abs(this.targetPose.x - nextX) < 1e-4
        && Math.abs(this.targetPose.y - nextY) < 1e-4
        && Math.abs(Math.log(Math.max(this.targetPose.zoom, 1e-6) / Math.max(nextZoom, 1e-6))) < 1e-4;
      if (settled) {
        this.pose = { ...this.targetPose };
        this.cancelDamping();
        return false;
      }
      this.pose = { x: nextX, y: nextY, zoom: nextZoom };
      return true;
    }
    return false;
  }

  private applyProgress(t: number) {
    if (!this.from || !this.to) {
      return;
    }
    this.pose = {
      x: lerp(this.from.x, this.to.x, t),
      y: lerp(this.from.y, this.to.y, t),
      zoom: lerpZoomLog(this.from.zoom, this.to.zoom, t),
    };
    if (t >= 1) {
      this.from = null;
      this.to = null;
      this.tween = null;
    }
  }

  private cancelFlyTo() {
    this.from = null;
    this.to = null;
    this.tween = null;
  }

  private cancelDamping() {
    this.targetPose = null;
    this.zoomAnchor = null;
    this.activeDampingLambda = 0;
  }

  private cancelAnimation() {
    this.cancelFlyTo();
    this.cancelDamping();
  }
}
