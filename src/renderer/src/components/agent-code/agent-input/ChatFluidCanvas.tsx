import { useEffect, useRef } from 'react'

/**
 * 输入框内的流体光斑：几颗大体积发光球在框内自由运动，撞墙反弹、彼此弹性碰撞，
 * 光晕用 lighter 叠加，重叠处更亮，整体像一团缓慢流动的液体。
 * 鼠标靠近会推开球体，点击注入能量脉冲。
 *
 * 球体半径只在初始化时确定一次，之后永远不变——不闪烁、不缩放、不做呼吸动画。
 * 纯 Canvas 逐帧模拟，不用 CSS 关键帧（关键帧做不出物理碰撞）。
 * 尊重 prefers-reduced-motion：只画一帧静态光斑。
 */
interface FluidBall {
  x: number
  y: number
  vx: number
  vy: number
  r: number
  color: [number, number, number]
  alpha: number
  mass: number
}

const PALETTE: Array<{ color: [number, number, number]; alpha: number }> = [
  { color: [255, 255, 255], alpha: 0.32 },
  { color: [150, 195, 255], alpha: 0.26 },
  { color: [255, 222, 180], alpha: 0.18 },
  { color: [130, 150, 190], alpha: 0.18 },
]

export function ChatFluidCanvas() {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current
    const host = canvas?.parentElement
    if (!canvas || !host) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    let width = 0
    let height = 0
    let balls: FluidBall[] = []
    let raf = 0
    let last = performance.now()
    let mouse = { x: -9999, y: -9999, active: false }
    let forcePulse = 0

    const makeBalls = (w: number, h: number) => {
      // 半径必须小于框高的一半：否则球同时顶到上下两墙，钳制逻辑互相矛盾，
      // 球会每帧在上下墙之间反复横跳，表现为「某个球一直抖」
      const base = Math.max(24, Math.min(h * 0.42, 92))
      balls = PALETTE.map((p) => {
        // 半径只在这里确定一次，之后永不改变：不闪烁、不缩放
        const r = Math.min(base * (0.78 + Math.random() * 0.42), h * 0.46)
        return {
          x: Math.random() * w,
          y: Math.random() * h,
          vx: (Math.random() > 0.5 ? 1 : -1) * (18 + Math.random() * 32),
          vy: (Math.random() > 0.5 ? 1 : -1) * (10 + Math.random() * 22),
          r,
          color: p.color,
          alpha: p.alpha,
          mass: r * r,
        }
      })
    }

    const resize = () => {
      const rect = host.getBoundingClientRect()
      const nw = rect.width
      const nh = rect.height
      if (nw <= 0 || nh <= 0) return
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      canvas.width = Math.round(nw * dpr)
      canvas.height = Math.round(nh * dpr)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      if (width === 0 || height === 0) {
        makeBalls(nw, nh)
      } else {
        // 窗口缩放只改位置，不改半径，球体大小保持恒定
        const sx = nw / width
        const sy = nh / height
        for (const b of balls) {
          b.x *= sx
          b.y *= sy
        }
      }
      width = nw
      height = nh
    }

    // 撞墙钳制：抽成函数，移动后和碰撞修正后都要跑一遍。
    // 碰撞的位置修正会把球推出边界，只钳一次的话下一帧又会被推出，造成抖动。
    const clampWalls = () => {
      for (const b of balls) {
        if (b.x - b.r < 0) { b.x = b.r; b.vx = Math.abs(b.vx) * 0.93 }
        else if (b.x + b.r > width) { b.x = width - b.r; b.vx = -Math.abs(b.vx) * 0.93 }
        if (b.y - b.r < 0) { b.y = b.r; b.vy = Math.abs(b.vy) * 0.93 }
        else if (b.y + b.r > height) { b.y = height - b.r; b.vy = -Math.abs(b.vy) * 0.93 }
      }
    }

    const step = (dt: number) => {
      // 鼠标推开
      if (mouse.active) {
        for (const b of balls) {
          const dx = b.x - mouse.x
          const dy = b.y - mouse.y
          const d = Math.hypot(dx, dy) || 1
          const influence = Math.max(0, 1 - d / (b.r * 2.8))
          if (influence > 0) {
            const f = influence * 280 * dt
            b.vx += (dx / d) * f
            b.vy += (dy / d) * f
          }
        }
      }

      // 点击能量脉冲
      if (forcePulse > 0) {
        for (const b of balls) {
          const dx = b.x - mouse.x
          const dy = b.y - mouse.y
          const d = Math.hypot(dx, dy) || 1
          const f = (forcePulse * 420 * dt) / (1 + d * 0.02)
          b.vx += (dx / d) * f
          b.vy += (dy / d) * f
        }
        forcePulse *= 0.86
        if (forcePulse < 0.02) forcePulse = 0
      }

      for (const b of balls) {
        // 微小随机扰动，避免陷入周期性轨道
        b.vx += (Math.random() - 0.5) * 5 * dt
        b.vy += (Math.random() - 0.5) * 5 * dt
        const speed = Math.hypot(b.vx, b.vy)
        const max = 110
        if (speed > max) {
          b.vx = (b.vx / speed) * max
          b.vy = (b.vy / speed) * max
        }
        b.vx *= 0.998
        b.vy *= 0.998
        b.x += b.vx * dt
        b.y += b.vy * dt
      }
      clampWalls()

      // 球球弹性碰撞：沿法线交换动量 + 分开重叠，产生「挤压」感
      for (let i = 0; i < balls.length; i++) {
        for (let j = i + 1; j < balls.length; j++) {
          const a = balls[i]
          const b = balls[j]
          let dx = b.x - a.x
          let dy = b.y - a.y
          let dist = Math.hypot(dx, dy)
          const min = a.r + b.r
          if (dist >= min) continue
          if (dist === 0) { dx = 1; dy = 0; dist = 1 }
          const nx = dx / dist
          const ny = dy / dist
          const overlap = min - dist
          const total = a.mass + b.mass
          a.x -= nx * overlap * (b.mass / total)
          a.y -= ny * overlap * (b.mass / total)
          b.x += nx * overlap * (a.mass / total)
          b.y += ny * overlap * (a.mass / total)
          const rel = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny
          if (rel > 0) continue
          const e = 0.94
          const impulse = (-(1 + e) * rel) / (1 / a.mass + 1 / b.mass)
          a.vx -= (impulse / a.mass) * nx
          a.vy -= (impulse / a.mass) * ny
          b.vx += (impulse / b.mass) * nx
          b.vy += (impulse / b.mass) * ny
        }
      }
      // 碰撞修正后再钳一次，避免被推到墙外的球卡在边界反复横跳
      clampWalls()
    }

    const draw = () => {
      ctx.clearRect(0, 0, width, height)
      const dark = document.documentElement.classList.contains('theme-dark')
      ctx.globalCompositeOperation = dark ? 'lighter' : 'source-over'
      for (const b of balls) {
        // reach 由固定的 r 推出：每帧都一样，球不会忽大忽小
        const reach = b.r * 1.85
        const [r, g, bl] = b.color
        const a = dark ? b.alpha : b.alpha * 0.55
        const grad = ctx.createRadialGradient(b.x, b.y, 0, b.x, b.y, reach)
        grad.addColorStop(0, `rgba(${r}, ${g}, ${bl}, ${a})`)
        grad.addColorStop(0.38, `rgba(${r}, ${g}, ${bl}, ${a * 0.52})`)
        grad.addColorStop(0.72, `rgba(${r}, ${g}, ${bl}, ${a * 0.18})`)
        grad.addColorStop(1, `rgba(${r}, ${g}, ${bl}, 0)`)
        ctx.fillStyle = grad
        ctx.beginPath()
        ctx.arc(b.x, b.y, reach, 0, Math.PI * 2)
        ctx.fill()
      }
    }

    const frame = (now: number) => {
      const dt = Math.min((now - last) / 1000, 0.05)
      last = now
      step(dt)
      draw()
      raf = requestAnimationFrame(frame)
    }

    const onPointerMove = (e: PointerEvent) => {
      const rect = host.getBoundingClientRect()
      mouse.x = e.clientX - rect.left
      mouse.y = e.clientY - rect.top
      mouse.active = true
    }
    const onPointerLeave = () => { mouse.active = false }
    const onPointerDown = (e: PointerEvent) => {
      const rect = host.getBoundingClientRect()
      mouse.x = e.clientX - rect.left
      mouse.y = e.clientY - rect.top
      forcePulse = 1.4
    }

    host.addEventListener('pointermove', onPointerMove)
    host.addEventListener('pointerleave', onPointerLeave)
    host.addEventListener('pointerdown', onPointerDown)

    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
    const start = () => {
      resize()
      draw()
      if (!reduced.matches && width > 0) raf = requestAnimationFrame(frame)
    }
    const stop = () => {
      if (raf) cancelAnimationFrame(raf)
      raf = 0
    }
    const onReduce = () => { stop(); start() }

    const ro = new ResizeObserver(() => { resize(); draw() })
    ro.observe(host)
    reduced.addEventListener('change', onReduce)
    start()

    return () => {
      stop()
      ro.disconnect()
      reduced.removeEventListener('change', onReduce)
      host.removeEventListener('pointermove', onPointerMove)
      host.removeEventListener('pointerleave', onPointerLeave)
      host.removeEventListener('pointerdown', onPointerDown)
    }
  }, [])

  return <canvas ref={ref} className="chat-fluid-canvas" aria-hidden="true" />
}
