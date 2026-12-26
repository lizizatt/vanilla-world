import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {initSync,Db2Table,Lighting,TextureFiles,ItemDisplays} from './pkg/flats_racer_web.js';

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

// A WDC3 file of plain fields, each [element bits, elements]; ids are a field when `inlineId`.
function synthTable(layout,fields,rows,{inlineId=false,parents=[]}={}){
  const recordSize=fields.reduce((sum,[width,n])=>sum+width*n/8,0),count=rows.length;
  const dataAt=72+40+fields.length*28,idList=inlineId?0:count*4,relations=parents.length?12+count*8:0;
  const bytes=new Uint8Array(dataAt+count*recordSize+idList+relations),view=new DataView(bytes.buffer);
  const u32=(at,value)=>view.setUint32(at,value,true),u16=(at,value)=>view.setUint16(at,value,true);
  bytes.set(new TextEncoder().encode('WDC3'));
  [count,fields.length,recordSize,0,0,layout,0,0,0].forEach((v,i)=>u32(4+i*4,v));
  u16(40,inlineId?0:4);
  [fields.length,0,0,fields.length*24,0,0,1].forEach((v,i)=>u32(44+i*4,v));
  [0,0,dataAt,count,0,0,idList,relations,0,0].forEach((v,i)=>u32(72+i*4,v));
  let bit=0;
  fields.forEach(([width,n],i)=>{
    view.setInt16(112+i*4,32-width,true);
    const info=112+fields.length*4+i*24;u16(info,bit);u16(info+2,width*n);bit+=width*n;
  });
  let at=dataAt;
  for(const [,values] of rows){
    let next=0;
    for(const [width,n] of fields)for(let i=0;i<n;i++,at+=width/8){
      const value=values[next++];
      if(width===8)view.setUint8(at,value);else if(width===16)u16(at,value);else u32(at,value);
    }
  }
  if(!inlineId)for(const [id] of rows){u32(at,id);at+=4;}
  if(parents.length){u32(at,count);parents.forEach((parent,i)=>{u32(at+12+i*8,parent);u32(at+16+i*8,i);});}
  return bytes;
}

const float=value=>new Uint32Array(new Float32Array([value]).buffer)[0];
const scalars=count=>Array.from({length:count},()=>[32,1]);

test('Lighting samples LightData and LightParams by time of day',()=>{
  const fields=scalars(43);fields[1]=fields[2]=[16,1];
  const row=(id,time,color,fogEnd)=>{
    const values=new Array(43).fill(0);values[0]=id;values[1]=12;values[2]=time;
    for(const i of [3,4,5,6,7,8,9,10,11,36,39])values[i]=color;
    values[21]=float(fogEnd);
    return [id,values];
  };
  const data=synthTable(0x360da016,fields,[row(1,720,0xff0000,100),row(2,2160,0x0000ff,300)],{inlineId:true});
  const paramFields=scalars(14);paramFields[0]=paramFields[1]=[32,3];paramFields[2]=paramFields[4]=[8,1];paramFields[3]=[16,1];
  const paramValues=new Array(18).fill(0);paramValues[7]=41;
  const lighting=new Lighting(data,synthTable(0xa7f31923,paramFields,[[12,paramValues]]));
  const noon=JSON.parse(lighting.sample(12,1440));
  for(const color of [noon.sun_color,noon.ambient_color,noon.fog.color,noon.sky.top,noon.sky.band2])assert.deepEqual(color,[0.5,0,0.5]);
  assert.equal(noon.fog.end,200);
  assert.equal(noon.params.light_skybox_id,41);
  assert.ok(noon.sun_direction[1]>0.9);
  assert.throws(()=>lighting.sample(13,0),/no LightData for LightParams 13/);
  lighting.free();
});

test('TextureFiles and ItemDisplays resolve gear textures and geoset groups',()=>{
  const textureData=synthTable(0xbd7c74c2,[[32,1],[8,1],[32,1]],[[501,[501,0,70]]],{inlineId:true});
  const textures=new TextureFiles(textureData);
  assert.equal(textures.file_data_id(70),501);
  assert.equal(textures.file_data_id(9),undefined);
  assert.deepEqual(JSON.parse(textures.files(70)),[{file_data_id:501,usage_type:0}]);
  const fields=scalars(16);
  for(const [i,n] of [[10,2],[11,2],[12,2],[13,6],[14,6],[15,2]])fields[i]=[32,n];
  const values=[...new Array(10).fill(0),...Array.from({length:20},(_,i)=>100+i)];
  const displays=new ItemDisplays(
    synthTable(0x9f3ab8a9,fields,[[33,values]]),
    synthTable(0xaa462c0e,[[8,1],[32,1]],[[1,[3,70]]],{parents:[33]}));
  const item=JSON.parse(displays.display(33,textures));
  assert.deepEqual(item.geoset_group,[106,107,108,109,110,111]);
  assert.deepEqual(item.model_material_resources_id,[102,103]);
  assert.deepEqual(item.textures,[{component_section:3,material_resources_id:70,files:[{file_data_id:501,usage_type:0}]}]);
  assert.throws(()=>new TextureFiles(synthDb2('WDC3')),/layout 0000CCDD, expected BD7C74C2/);
  displays.free();textures.free();
});
