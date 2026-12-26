//! Lighting and item appearance lookups over the DB2 tables of client 1.60.1.71346. Field numbers
//! and layout hashes are from WoWDBDefs; a table with another layout is refused.

use std::collections::HashMap;

use benilla_dbc::db2::{Db2Row, Db2Table, Error};
use serde_json::{json, Value};
use wasm_bindgen::prelude::*;

use crate::db2::MAX_FILE;

const LIGHT_DATA_LAYOUT: u32 = 0x360D_A016;
const LIGHT_PARAMS_LAYOUT: u32 = 0xA7F3_1923;
const TEXTURE_FILE_DATA_LAYOUT: u32 = 0xBD7C_74C2;
const ITEM_DISPLAY_INFO_LAYOUT: u32 = 0x9F3A_B8A9;
const ITEM_DISPLAY_MATERIAL_LAYOUT: u32 = 0xAA46_2C0E;

/// Light times are half-minutes, so noon is 1440.
const DAY: f32 = 2880.0;

type Result<T> = std::result::Result<T, String>;

fn text(error: Error) -> String {
    error.to_string()
}

fn open(name: &str, bytes: Vec<u8>, layout: u32) -> Result<Db2Table> {
    if bytes.len() > MAX_FILE {
        return Err(format!("{name} exceeds 64 MiB"));
    }
    let table = Db2Table::parse(bytes, &[]).map_err(text)?;
    let found = table.db2().header().layout_hash;
    if found != layout {
        return Err(format!(
            "{name} has layout {found:08X}, expected {layout:08X}"
        ));
    }
    Ok(table)
}

/// The same arc the renderer's `sunDirection` follows, y up.
fn sun_direction(time: f32) -> [f32; 3] {
    let angle = std::f32::consts::PI * (time - 720.0) / 1440.0;
    let v = [angle.cos(), angle.sin(), 0.35];
    let length = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    v.map(|x| x / length)
}

struct LightRow {
    time: f32,
    /// DirectColor, AmbientColor, SkyTop, SkyMiddle, SkyBand1, SkyBand2, SkySmog, SkyFog,
    /// SunColor, EndFogColor, SunFogColor.
    colors: [u32; 11],
    /// FogEnd, FogScaler, FogDensity, EndFogColorDistance, FogStartOffset.
    fog: [f32; 5],
}

const COLOR_FIELDS: [usize; 11] = [3, 4, 5, 6, 7, 8, 9, 10, 11, 36, 39];
const FOG_FIELDS: [usize; 5] = [21, 22, 23, 37, 38];

fn light_row(row: Db2Row) -> Result<(u32, LightRow)> {
    let mut colors = [0; 11];
    for (color, field) in colors.iter_mut().zip(COLOR_FIELDS) {
        *color = row.u32(field).map_err(text)?;
    }
    let mut fog = [0.0; 5];
    for (value, field) in fog.iter_mut().zip(FOG_FIELDS) {
        *value = row.f32(field).map_err(text)?;
    }
    let params = u32::from(row.u16(1).map_err(text)?);
    let time = f32::from(row.u16(2).map_err(text)?);
    Ok((params, LightRow { time, colors, fog }))
}

fn light_params(row: Db2Row) -> Result<Value> {
    let float = |field| row.f32(field).map_err(text);
    let uint = |field| row.u32(field).map_err(text);
    let byte = |field| row.u8(field).map_err(text);
    Ok(json!({
        "id": row.id(),
        "override_sun_position": row.array::<f32>(1).map_err(text)?,
        "highlight_sky": byte(2)?,
        "light_skybox_id": row.u16(3).map_err(text)?,
        "cloud_type_id": byte(4)?,
        "glow": float(5)?,
        "water_shallow_alpha": float(6)?,
        "water_deep_alpha": float(7)?,
        "ocean_shallow_alpha": float(8)?,
        "ocean_deep_alpha": float(9)?,
        "flags": uint(10)?,
        "sun_polar": float(12)?,
        "sun_azimuth": float(13)?,
    }))
}

/// Stored as `0x00RRGGBB`.
fn rgb(color: u32) -> [f32; 3] {
    [16, 8, 0].map(|shift| ((color >> shift) & 0xFF) as f32 / 255.0)
}

#[wasm_bindgen]
pub struct Lighting {
    /// Keyed by LightParams id, each list ordered by time.
    data: HashMap<u32, Vec<LightRow>>,
    params: Db2Table,
}

impl Lighting {
    fn load(light_data: Vec<u8>, params: Vec<u8>) -> Result<Self> {
        let table = open("LightData", light_data, LIGHT_DATA_LAYOUT)?;
        let mut data: HashMap<u32, Vec<LightRow>> = HashMap::new();
        for row in table.rows() {
            let (id, row) = light_row(row)?;
            data.entry(id).or_default().push(row);
        }
        for rows in data.values_mut() {
            rows.sort_by(|a, b| a.time.total_cmp(&b.time));
        }
        let params = open("LightParams", params, LIGHT_PARAMS_LAYOUT)?;
        Ok(Self { data, params })
    }

    fn evaluate(&self, params_id: u32, time_of_day: f32) -> Result<Value> {
        if !time_of_day.is_finite() {
            return Err("time_of_day is not finite".into());
        }
        let rows = self
            .data
            .get(&params_id)
            .ok_or_else(|| format!("no LightData for LightParams {params_id}"))?;
        let time = time_of_day.rem_euclid(DAY);
        // The keyframes wrap around midnight.
        let upper = rows.partition_point(|r| r.time <= time);
        let from = &rows[(upper + rows.len() - 1) % rows.len()];
        let to = &rows[upper % rows.len()];
        let span = (to.time - from.time).rem_euclid(DAY);
        let t = if span > 0.0 {
            (time - from.time).rem_euclid(DAY) / span
        } else {
            0.0
        };
        let mix = |a: f32, b: f32| a + (b - a) * t;
        let color = |i: usize| {
            let (a, b) = (rgb(from.colors[i]), rgb(to.colors[i]));
            [0, 1, 2].map(|c| mix(a[c], b[c]))
        };
        let fog = |i: usize| mix(from.fog[i], to.fog[i]);
        let params = light_params(self.params.row(params_id).map_err(text)?)?;
        Ok(json!({
            "time_of_day": time,
            "sun_direction": sun_direction(time),
            "direct_color": color(0),
            "ambient_color": color(1),
            "sun_color": color(8),
            "sky": {
                "top": color(2),
                "middle": color(3),
                "band1": color(4),
                "band2": color(5),
                "smog": color(6),
                "fog": color(7),
            },
            "fog": {
                "color": color(7),
                "end_color": color(9),
                "sun_color": color(10),
                "end": fog(0),
                "scaler": fog(1),
                "density": fog(2),
                "end_color_distance": fog(3),
                "start_offset": fog(4),
            },
            "params": params,
        }))
    }
}

#[wasm_bindgen]
impl Lighting {
    #[wasm_bindgen(constructor)]
    pub fn new(
        light_data: Vec<u8>,
        light_params: Vec<u8>,
    ) -> std::result::Result<Lighting, JsValue> {
        Self::load(light_data, light_params).map_err(|e| JsValue::from_str(&e))
    }

    /// JSON of the light at `time_of_day` (half-minutes, wrapping at 2880). Colors are 0..1 RGB and
    /// fog distances are the table's own units.
    pub fn sample(
        &self,
        light_params_id: u32,
        time_of_day: f32,
    ) -> std::result::Result<String, JsValue> {
        self.evaluate(light_params_id, time_of_day)
            .map(|v| v.to_string())
            .map_err(|e| JsValue::from_str(&e))
    }
}

/// TextureFileData, indexed by MaterialResourcesID.
#[wasm_bindgen]
pub struct TextureFiles(HashMap<u32, Vec<(u8, u32)>>);

impl TextureFiles {
    fn load(bytes: Vec<u8>) -> Result<Self> {
        let table = open("TextureFileData", bytes, TEXTURE_FILE_DATA_LAYOUT)?;
        let mut materials: HashMap<u32, Vec<(u8, u32)>> = HashMap::new();
        for row in table.rows() {
            let usage = row.u8(1).map_err(text)?;
            let material = row.u32(2).map_err(text)?;
            materials
                .entry(material)
                .or_default()
                .push((usage, row.id()));
        }
        materials
            .values_mut()
            .for_each(|files| files.sort_unstable());
        Ok(Self(materials))
    }

    fn list(&self, material: u32) -> Value {
        self.0
            .get(&material)
            .into_iter()
            .flatten()
            .map(|&(usage, file)| json!({"file_data_id": file, "usage_type": usage}))
            .collect()
    }
}

#[wasm_bindgen]
impl TextureFiles {
    #[wasm_bindgen(constructor)]
    pub fn new(bytes: Vec<u8>) -> std::result::Result<TextureFiles, JsValue> {
        Self::load(bytes).map_err(|e| JsValue::from_str(&e))
    }

    /// The texture of the lowest usage type, if the material has any.
    pub fn file_data_id(&self, material_resources_id: u32) -> Option<u32> {
        let files = self.0.get(&material_resources_id)?;
        files.first().map(|&(_, file)| file)
    }

    /// JSON array of every `{file_data_id, usage_type}` of the material.
    pub fn files(&self, material_resources_id: u32) -> String {
        self.list(material_resources_id).to_string()
    }
}

/// ItemDisplayInfo joined with its ItemDisplayInfoMaterialRes rows.
#[wasm_bindgen]
pub struct ItemDisplays {
    info: Db2Table,
    /// `(ComponentSection, MaterialResourcesID)` by ItemDisplayInfo id.
    materials: HashMap<u32, Vec<(u8, u32)>>,
}

impl ItemDisplays {
    fn load(info: Vec<u8>, material_res: Vec<u8>) -> Result<Self> {
        let info = open("ItemDisplayInfo", info, ITEM_DISPLAY_INFO_LAYOUT)?;
        let table = open(
            "ItemDisplayInfoMaterialRes",
            material_res,
            ITEM_DISPLAY_MATERIAL_LAYOUT,
        )?;
        let mut materials: HashMap<u32, Vec<(u8, u32)>> = HashMap::new();
        for row in table.rows() {
            if let Some(display) = row.parent().map_err(text)? {
                let section = row.u8(0).map_err(text)?;
                let material = row.u32(1).map_err(text)?;
                materials
                    .entry(display)
                    .or_default()
                    .push((section, material));
            }
        }
        materials.values_mut().for_each(|m| m.sort_unstable());
        Ok(Self { info, materials })
    }

    fn describe(&self, id: u32, files: &TextureFiles) -> Result<Value> {
        let row = self.info.row(id).map_err(text)?;
        let ints = |field| row.array::<i32>(field).map_err(text);
        let uints = |field| row.array::<u32>(field).map_err(text);
        let textures: Vec<Value> = self
            .materials
            .get(&id)
            .into_iter()
            .flatten()
            .map(|&(section, material)| {
                json!({
                    "component_section": section,
                    "material_resources_id": material,
                    "files": files.list(material),
                })
            })
            .collect();
        Ok(json!({
            "id": id,
            "geoset_group_override": row.i32(0).map_err(text)?,
            "flags": row.u32(9).map_err(text)?,
            "model_resources_id": uints(10)?,
            "model_material_resources_id": uints(11)?,
            "model_type": ints(12)?,
            "geoset_group": ints(13)?,
            "attachment_geoset_group": ints(14)?,
            "helmet_geoset_vis": ints(15)?,
            "textures": textures,
        }))
    }
}

#[wasm_bindgen]
impl ItemDisplays {
    #[wasm_bindgen(constructor)]
    pub fn new(
        item_display_info: Vec<u8>,
        item_display_info_material_res: Vec<u8>,
    ) -> std::result::Result<ItemDisplays, JsValue> {
        Self::load(item_display_info, item_display_info_material_res)
            .map_err(|e| JsValue::from_str(&e))
    }

    /// JSON of one display's geoset groups, models and per-section textures.
    pub fn display(
        &self,
        item_display_id: u32,
        textures: &TextureFiles,
    ) -> std::result::Result<String, JsValue> {
        self.describe(item_display_id, textures)
            .map(|v| v.to_string())
            .map_err(|e| JsValue::from_str(&e))
    }
}

#[cfg(test)]
mod tests;
