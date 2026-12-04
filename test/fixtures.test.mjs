import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const bytes = name => readFile(new URL('../' + name, import.meta.url))
test('资料保留设备差异和台架记录', async () => {
  const d = JSON.parse(await bytes('data/inputs.json'))
  const packets = d.rtp.map(p=>Buffer.from(p.hex,'hex'))
  assert.equal(packets[0].readUInt16BE(2),65535)
  assert.equal(packets[1].readUInt16BE(2),0)
  assert.equal(packets[2].readUInt16BE(2),0)
  assert.notEqual(d.rtp[1].boot,d.rtp[2].boot)
  assert.notEqual(packets[3].readUInt32BE(8),packets[2].readUInt32BE(8))
  assert.equal(packets[4].readUInt16BE(2)-packets[5].readUInt16BE(2),1)
  for(const s of d.sources){
    const r=await bytes(s.file)
    const m=await bytes(s.capture)
    assert.equal(r.toString('ascii',0,4),'RIFF')
    assert.equal(m.readUInt32LE(24),8000)
    assert(m.length>r.length)
  }
  assert(d.programWindows[1].range[0]<d.testWindows[0].range[0])
})
