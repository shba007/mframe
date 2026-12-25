/** The standard screen shapes, widest first. Shared by the app and the tools. */
export const ASPECTS = [
  '21:9',
  '16:9',
  '16:10',
  '3:2',
  '4:3',
  '1:1',
  '3:4',
  '2:3',
  '9:16',
  '9:20',
] as const

/** Width by height, or 0 for something else. */
export function parseAspect(aspect: string): number {
  const [w, h] = aspect.split(':').map(Number)
  return w && h ? w / h : 0
}

/** How different two shapes are: 0 for the same. */
export const shapeDistance = (a: number, b: number) => Math.abs(Math.log(a / b))

/** The standard shape closest to a picture's real one. */
export function nearestAspect(width: number, height: number): string {
  const ratio = width / height
  return ASPECTS.reduce((best, next) =>
    shapeDistance(parseAspect(next), ratio) < shapeDistance(parseAspect(best), ratio) ? next : best,
  )
}