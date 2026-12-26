use super::*;

/// A WDC3 file of plain fields, each `(element bits, elements)`, with every row's values flattened.
/// `inline_id` rows carry their id as field 0; otherwise ids go in an id list.
fn db2(
    layout: u32,
    fields: &[(u16, u16)],
    inline_id: bool,
    rows: &[(u32, Vec<u32>)],
    parents: &[u32],
) -> Vec<u8> {
    let le = |v: &[u32]| v.iter().flat_map(|v| v.to_le_bytes()).collect::<Vec<u8>>();
    let record_size: u32 = fields.iter().map(|&(w, n)| u32::from(w * n) / 8).sum();
    let (count, n) = (rows.len() as u32, fields.len() as u32);
    let mut out = b"WDC3".to_vec();
    out.extend(le(&[count, n, record_size, 0, 0, layout, 0, 0, 0]));
    out.extend(u16::to_le_bytes(if inline_id { 0 } else { 4 }));
    out.extend(0u16.to_le_bytes());
    out.extend(le(&[n, 0, 0, n * 24, 0, 0, 1]));
    let data_at = out.len() as u32 + 40 + n * 28;
    let id_list = if inline_id { 0 } else { count * 4 };
    let relations = if parents.is_empty() {
        0
    } else {
        12 + count * 8
    };
    out.extend(le(&[0, 0, data_at, count, 0, 0, id_list, relations, 0, 0]));
    let mut offset = 0u16;
    for &(width, _) in fields {
        out.extend((32 - width as i16).to_le_bytes());
        out.extend(0u16.to_le_bytes());
    }
    for &(width, elements) in fields {
        out.extend(offset.to_le_bytes());
        out.extend((width * elements).to_le_bytes());
        out.extend([0; 20]);
        offset += width * elements;
    }
    for (_, values) in rows {
        let mut values = values.iter();
        for &(width, elements) in fields {
            for _ in 0..elements {
                let value = values.next().unwrap().to_le_bytes();
                out.extend(&value[..usize::from(width / 8)]);
            }
        }
    }
    if !inline_id {
        out.extend(rows.iter().flat_map(|(id, _)| id.to_le_bytes()));
    }
    if !parents.is_empty() {
        out.extend(le(&[count, 0, 0]));
        for (i, &parent) in parents.iter().enumerate() {
            out.extend(le(&[parent, i as u32]));
        }
    }
    out
}

fn light_data() -> Vec<u8> {
    let mut fields = vec![(32, 1); 43];
    let row = |id: u32, time: u32, color: u32, fog_end: f32| {
        let mut v = vec![0; 43];
        // LightParamID and Time are 16-bit columns; pallet words may have junk above them.
        (v[0], v[1], v[2]) = (id, 0xABCD_000C, 0x5A5A_0000 | time);
        for field in COLOR_FIELDS {
            v[field] = color;
        }
        v[21] = fog_end.to_bits();
        (id, v)
    };
    let rows = [
        row(1, 2160, 0x00_00_00_FF, 300.0),
        row(2, 720, 0x00_FF_00_00, 100.0),
    ];
    db2(LIGHT_DATA_LAYOUT, &fields, true, &rows, &[])
}

fn light_params_table() -> Vec<u8> {
    let mut fields = vec![(32, 1); 14];
    fields[0] = (32, 3);
    fields[1] = (32, 3);
    fields[2] = (8, 1);
    fields[3] = (16, 1);
    fields[4] = (8, 1);
    let mut values = vec![0; 18];
    values[7] = 41; // LightSkyboxID
    values[9] = 0.5f32.to_bits(); // Glow
    db2(LIGHT_PARAMS_LAYOUT, &fields, false, &[(12, values)], &[])
}

#[test]
fn light_interpolates_between_keyframes_and_wraps_at_midnight() {
    let lighting = Lighting::load(light_data(), light_params_table()).unwrap();
    let noon = lighting.evaluate(12, 1440.0).unwrap();
    assert_eq!(noon["sky"]["top"], json!([0.5, 0.0, 0.5]));
    assert_eq!(noon["ambient_color"], json!([0.5, 0.0, 0.5]));
    assert_eq!(noon["fog"]["end"], 200.0);
    assert_eq!(noon["params"]["light_skybox_id"], 41);
    assert_eq!(noon["params"]["glow"], 0.5);
    assert!(noon["sun_direction"][1].as_f64().unwrap() > 0.9);
    let morning = lighting.evaluate(12, 720.0).unwrap();
    assert_eq!(morning["direct_color"], json!([1.0, 0.0, 0.0]));
    let midnight = lighting.evaluate(12, 2880.0).unwrap();
    assert_eq!(midnight["time_of_day"], 0.0);
    assert_eq!(midnight["fog"]["color"], json!([0.5, 0.0, 0.5]));
    assert!(lighting.evaluate(13, 0.0).is_err());
    assert!(lighting.evaluate(12, f32::NAN).is_err());
}

fn texture_files() -> Vec<u8> {
    let rows = [
        (500, vec![500, 1, 70]),
        (501, vec![501, 0, 70]),
        (502, vec![502, 0, 71]),
    ];
    db2(
        TEXTURE_FILE_DATA_LAYOUT,
        &[(32, 1), (8, 1), (32, 1)],
        true,
        &rows,
        &[],
    )
}

#[test]
fn item_displays_join_materials_to_texture_files() {
    let files = TextureFiles::load(texture_files()).unwrap();
    assert_eq!(files.file_data_id(70), Some(501));
    assert_eq!(files.file_data_id(9), None);
    assert_eq!(files.files(9), "[]");

    let mut fields = vec![(32, 1); 16];
    for (field, elements) in [(10, 2), (11, 2), (12, 2), (13, 6), (14, 6), (15, 2)] {
        fields[field] = (32, elements);
    }
    // Ten scalars, then the arrays counting up from 100.
    let mut values = vec![0; 10];
    values.extend(100..120);
    values[0] = u32::MAX;
    let info = db2(
        ITEM_DISPLAY_INFO_LAYOUT,
        &fields,
        false,
        &[(33, values)],
        &[],
    );
    let materials = db2(
        ITEM_DISPLAY_MATERIAL_LAYOUT,
        &[(8, 1), (32, 1)],
        false,
        &[(1, vec![4, 71]), (2, vec![3, 70])],
        &[33, 33],
    );
    let displays = ItemDisplays::load(info, materials).unwrap();
    let item = displays.describe(33, &files).unwrap();
    assert_eq!(item["geoset_group_override"], -1);
    assert_eq!(item["model_resources_id"], json!([100, 101]));
    assert_eq!(item["geoset_group"], json!([106, 107, 108, 109, 110, 111]));
    assert_eq!(item["helmet_geoset_vis"], json!([118, 119]));
    assert_eq!(item["textures"][0]["component_section"], 3);
    assert_eq!(item["textures"][0]["files"][0]["file_data_id"], 501);
    assert_eq!(item["textures"][1]["material_resources_id"], 71);
    assert!(displays.describe(34, &files).is_err());
}

#[test]
fn another_layout_is_refused() {
    let error = TextureFiles::load(light_data()).err().unwrap();
    assert_eq!(
        error,
        "TextureFileData has layout 360DA016, expected BD7C74C2"
    );
}
