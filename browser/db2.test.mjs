import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {initSync,Db2Table} from './pkg/flats_racer_web.js';

initSync({module:readFileSync(new URL('./pkg/flats_racer_web_bg.wasm',import.meta.url))});

// One record (id 9): a string, an i16 pair, a float and a u64.
function synthDb2(magic){
  const prefix=magic==='WDC5'?132:0,fields=[[0,0,32],[16,32,32],[0,64,32],[-32,96,64]];
  const headerEnd=72+prefix,dataAt=headerEnd+40+fields.length*28,recordSize=20,strings=new TextEncoder().encode('Zephras\0');
  const bytes=new Uint8Array(dataAt+recordSize+strings.length+4),view=new DataView(bytes.buffer);
  const u32=(at,value)=>view.setUint32(at,value,true),u16=(at,value)=>view.setUint16(at,value,true);
  bytes.set(new TextEncoder().encode(magic));
  [1,fields.length,recordSize,strings.length,0xaabb,0xccdd,9,9,0].forEach((v,i)=>u32(4+prefix+i*4,v));
  u16(40+prefix,4);
  [fields.length,0,0,fields.length*24,0,0,1].forEach((v,i)=>u32(44+prefix+i*4,v));
  [0,0,dataAt,1,strings.length,0,4,0,0,0].forEach((v,i)=>u32(headerEnd+i*4,v));
  fields.forEach(([size,offset,width],i)=>{
    view.setInt16(headerEnd+40+i*4,size,true);u16(headerEnd+42+i*4,offset/8);
    const info=headerEnd+40+fields.length*4+i*24;u16(info,offset);u16(info+2,width);
  });
  u32(dataAt,recordSize); // string offset, from this field to the block after the records
  view.setInt16(dataAt+4,-2,true);view.setInt16(dataAt+6,7,true);
  view.setFloat32(dataAt+8,1.5,true);view.setBigUint64(dataAt+12,0x123456789an,true);
  bytes.set(strings,dataAt+recordSize);
  u32(dataAt+recordSize+strings.length,9);
  return bytes;
}

test('Db2Table reads WDC3, WDC4 and WDC5 through the wasm bindings',()=>{
  for(const magic of ['WDC3','WDC4','WDC5']){
    const table=new Db2Table(synthDb2(magic),new Uint32Array());
    assert.equal(table.table_hash,0xaabb);
    assert.equal(table.layout_hash,0xccdd);
    assert.equal(table.field_count,4);
    assert.deepEqual([...table.ids()],[9]);
    assert.deepEqual(table.strings(9,0),['Zephras']);
    assert.equal(table.array_len(1),2);
    assert.deepEqual([...table.ints(9,1)],[-2,7]);
    assert.deepEqual([...table.uints(9,1)],[0xfffe,7]);
    assert.deepEqual([...table.floats(9,2)],[1.5]);
    assert.deepEqual([...table.u64s(9,3)],[0x123456789an]);
    assert.equal(table.relation(9),undefined);
    assert.throws(()=>table.uints(1,0),/no record with id 1/);
    table.free();
  }
});

test('Db2Table rejects other formats and truncated files',()=>{
  assert.throws(()=>new Db2Table(new TextEncoder().encode('WDBC'),new Uint32Array()),/bad magic/);
  assert.throws(()=>new Db2Table(synthDb2('WDC3').subarray(0,90),new Uint32Array()),/truncated/);
});
