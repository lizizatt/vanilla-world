//! JS bindings for the DB2 reader. Fields are addressed by index; the caller knows their types.

use benilla_dbc::db2::{Db2, Error};
use wasm_bindgen::prelude::*;

pub(crate) const MAX_FILE: usize = 64 * 1024 * 1024;

fn js(error: Error) -> JsValue {
    JsValue::from_str(&error.to_string())
}

#[wasm_bindgen]
pub struct Db2Table(Db2);

#[wasm_bindgen]
impl Db2Table {
    /// `string_fields` lists the string columns of a sparse table; fixed-record tables ignore it.
    #[wasm_bindgen(constructor)]
    pub fn new(bytes: Vec<u8>, string_fields: &[u32]) -> Result<Db2Table, JsValue> {
        if bytes.len() > MAX_FILE {
            return Err(JsValue::from_str("DB2 file exceeds 64 MiB"));
        }
        let string_fields: Vec<usize> = string_fields.iter().map(|&f| f as usize).collect();
        Db2::parse(bytes, &string_fields).map(Db2Table).map_err(js)
    }

    #[wasm_bindgen(getter)]
    pub fn table_hash(&self) -> u32 {
        self.0.header().table_hash
    }

    #[wasm_bindgen(getter)]
    pub fn layout_hash(&self) -> u32 {
        self.0.header().layout_hash
    }

    #[wasm_bindgen(getter)]
    pub fn field_count(&self) -> usize {
        self.0.field_count()
    }

    pub fn ids(&self) -> Vec<u32> {
        self.0.ids().collect()
    }

    pub fn array_len(&self, field: usize) -> Result<usize, JsValue> {
        self.0.array_len(field).map_err(js)
    }

    /// A field's elements as unsigned integers, truncated to 32 bits.
    pub fn uints(&self, id: u32, field: usize) -> Result<Vec<u32>, JsValue> {
        let cells = self.0.cells(id, field).map_err(js)?;
        Ok(cells.iter().map(|c| c.unsigned() as u32).collect())
    }

    /// A field's elements sign-extended from their stored width, truncated to 32 bits.
    pub fn ints(&self, id: u32, field: usize) -> Result<Vec<i32>, JsValue> {
        let cells = self.0.cells(id, field).map_err(js)?;
        Ok(cells.iter().map(|c| c.signed() as i32).collect())
    }

    pub fn floats(&self, id: u32, field: usize) -> Result<Vec<f32>, JsValue> {
        let cells = self.0.cells(id, field).map_err(js)?;
        Ok(cells.iter().map(|c| c.float()).collect())
    }

    /// A 64-bit field's elements, as a `BigUint64Array`.
    pub fn u64s(&self, id: u32, field: usize) -> Result<Vec<u64>, JsValue> {
        let cells = self.0.cells(id, field).map_err(js)?;
        Ok(cells.iter().map(|c| c.unsigned()).collect())
    }

    pub fn strings(&self, id: u32, field: usize) -> Result<Vec<String>, JsValue> {
        self.0.strings(id, field).map_err(js)
    }

    /// The parent id from the relationship data, if any.
    pub fn relation(&self, id: u32) -> Result<Option<u32>, JsValue> {
        self.0.relation(id).map_err(js)
    }
}
