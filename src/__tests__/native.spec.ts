import { describe, expect, it } from 'vite-plus/test'
import { isLocalFilePath, stripQuotes } from '@/services/native'

describe('native helpers', () => {
  it('strips surrounding quotes from pasted local paths', () => {
    expect(stripQuotes('  "C:\\Walls\\reg.json"  ')).toBe('C:\\Walls\\reg.json')
    expect(stripQuotes("'/storage/emulated/0/reg.json'")).toBe('/storage/emulated/0/reg.json')
  })

  it('distinguishes local file paths from remote URLs and bundled /store/ paths', () => {
    expect(isLocalFilePath('D:\\walls\\reg.json')).toBe(true)
    expect(isLocalFilePath('/storage/emulated/0/Download/reg.json')).toBe(true)
    expect(isLocalFilePath('file:///C:/walls/reg.json')).toBe(true)
    expect(isLocalFilePath('/store/nature.json')).toBe(false)
    expect(isLocalFilePath('https://example.com/reg.json')).toBe(false)
  })
})