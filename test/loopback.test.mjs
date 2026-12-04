import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import test from 'node:test'

test('本机 UDP 可收发原始二进制负载',{timeout:2000},async t=>{
  const a=createSocket('udp4'), b=createSocket('udp4')
  t.after(()=>{a.close();b.close()})
  a.bind(0,'127.0.0.1')
  await once(a,'listening')
  const incoming=once(a,'message')
  const payload=Buffer.from([128,96,0,4,0,0,0,37,0,0,4,0,0,14])
  b.send(payload,a.address().port,'127.0.0.1')
  const [rx]=await incoming
  assert.deepEqual(rx,payload)
})
