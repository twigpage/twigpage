import { useEffect, useState } from 'react'
import { loadKatex, type MathResult, renderMath } from './katex.ts'

export function useMath(source: string, displayMode: boolean): MathResult | null {
  const [result, setResult] = useState<MathResult | null>(null)
  useEffect(() => {
    if (!source.trim()) {
      setResult(null)
      return
    }
    let alive = true
    void loadKatex().then(
      (katex) => alive && setResult(renderMath(katex, source, displayMode)),
      (error: unknown) => alive && setResult({ ok: false, error: String(error) }),
    )
    return () => {
      alive = false
    }
  }, [source, displayMode])
  return result
}
