//! A WDC3/WDC4/WDC5 (`.db2`) reader. Like WDBC the file has no column types: fields are addressed
//! by index and the caller picks the interpretation. Only sparse (offset map) tables need to be
//! told which fields are strings, because those sit inline and set where later fields start.

use std::collections::{BTreeMap, HashMap};
use std::ops::Range;

use benilla_bytes::{capped, ByteExt};

mod table;
pub use table::{Db2Row, Db2Table, Db2Value};

/// Header flag: records are variable-sized and located by an offset map.
const FLAG_OFFSET_MAP: u16 = 0x01;
/// Header flag: the offset map's id list precedes the relationship data.
const FLAG_SECONDARY_KEY: u16 = 0x02;
/// Header flag: ids come from an id list rather than a record field.
const FLAG_NON_INLINE_ID: u16 = 0x04;

const SECTION_HEADER_LEN: usize = 40;
const STORAGE_INFO_LEN: usize = 24;

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    NotWdc,
    Truncated(&'static str),
    Invalid(&'static str),
    UnknownId(u32),
    UnknownField(usize),
    /// A sparse table's field was read as the other kind than `string_fields` declared.
    FieldKind(usize),
    /// A field's value does not fit the type it was read as.
    OutOfRange(usize),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::NotWdc => write!(f, "not a WDC3/WDC4/WDC5 file (bad magic)"),
            Error::Truncated(what) => write!(f, "truncated DB2: {what}"),
            Error::Invalid(what) => write!(f, "invalid DB2: {what}"),
            Error::UnknownId(id) => write!(f, "no record with id {id}"),
            Error::UnknownField(i) => write!(f, "no field {i}"),
            Error::OutOfRange(i) => write!(f, "field {i} does not fit the requested type"),
            Error::FieldKind(i) => {
                write!(
                    f,
                    "field {i} of a sparse table does not match string_fields"
                )
            }
        }
    }
}

impl std::error::Error for Error {}

type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Version {
    Wdc3,
    Wdc4,
    Wdc5,
}

#[derive(Debug, Clone, Copy)]
pub struct Header {
    pub version: Version,
    pub record_count: u32,
    pub field_count: u32,
    pub record_size: u32,
    pub table_hash: u32,
    pub layout_hash: u32,
    pub locale: u32,
    pub flags: u16,
    pub id_index: u16,
}

/// One numeric element: its bits and how many of them the file stores.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cell {
    raw: u64,
    bits: u32,
}

impl Cell {
    fn new(raw: u64, bits: u32) -> Self {
        Self { raw, bits }
    }

    pub fn unsigned(self) -> u64 {
        self.raw
    }

    /// Sign-extended from the stored width.
    pub fn signed(self) -> i64 {
        sign_extend(self.raw, self.bits)
    }

    pub fn float(self) -> f32 {
        f32::from_bits(self.raw as u32)
    }
}

fn sign_extend(raw: u64, bits: u32) -> i64 {
    match bits {
        1..=63 => ((raw << (64 - bits)) as i64) >> (64 - bits),
        _ => raw as i64,
    }
}

#[derive(Debug)]
enum Storage {
    Plain,
    Bitpacked {
        signed: bool,
    },
    Common {
        default: u32,
        values: HashMap<u32, u32>,
    },
    Pallet {
        values: Range<usize>,
    },
    PalletArray {
        values: Range<usize>,
        count: usize,
    },
}

#[derive(Debug)]
struct Field {
    /// Width of one element of a plain field.
    element_bits: u32,
    offset_bits: usize,
    size_bits: usize,
    storage: Storage,
}

#[derive(Debug, Clone, Copy)]
struct Row {
    start: usize,
    len: usize,
    /// Position among all sections' records, which relative string offsets count from.
    index: usize,
    relation: Option<u32>,
}

#[derive(Debug)]
struct StringBlock {
    /// Offset of this block within all sections' string blocks laid end to end.
    base: usize,
    range: Range<usize>,
}

#[derive(Debug)]
enum Decoded {
    Cells(Vec<Cell>),
    Strings(Vec<String>),
}

/// A parsed DB2 file; records are decoded on demand.
#[derive(Debug)]
pub struct Db2 {
    data: Vec<u8>,
    header: Header,
    fields: Vec<Field>,
    string_fields: Vec<usize>,
    rows: BTreeMap<u32, Row>,
    strings: Vec<StringBlock>,
    /// Size of all sections' fixed-size record data.
    records_len: usize,
}

struct Reader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn take(&mut self, len: usize, what: &'static str) -> Result<&'a [u8]> {
        let bytes = self
            .data
            .bytes_at(self.pos, len)
            .ok_or(Error::Truncated(what))?;
        self.pos += len;
        Ok(bytes)
    }

    fn array(&mut self, count: usize, size: usize, what: &'static str) -> Result<&'a [u8]> {
        self.take(count.checked_mul(size).ok_or(Error::Truncated(what))?, what)
    }

    fn u16(&mut self) -> Result<u16> {
        let b = self.take(2, "header")?;
        Ok(u16::from_le_bytes([b[0], b[1]]))
    }

    fn u32(&mut self) -> Result<u32> {
        let b = self.take(4, "header")?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }
}

fn u32s(bytes: &[u8]) -> Vec<u32> {
    bytes
        .as_chunks::<4>()
        .0
        .iter()
        .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
        .collect()
}

/// `count` bits (at most 64) from bit `offset`, least significant first.
fn read_bits(record: &[u8], offset: usize, count: usize) -> Result<u64> {
    let end = offset.checked_add(count).ok_or(Error::Truncated("field"))?;
    if count > 64 || end.div_ceil(8) > record.len() {
        return Err(Error::Truncated("field"));
    }
    let mut value = 0u64;
    let mut done = 0;
    while done < count {
        let bit = offset + done;
        let take = (8 - bit % 8).min(count - done);
        let part = (u64::from(record[bit / 8]) >> (bit % 8)) & ((1 << take) - 1);
        value |= part << done;
        done += take;
    }
    Ok(value)
}

struct Section {
    encrypted: bool,
    file_offset: usize,
    record_count: usize,
    string_table_size: usize,
    offset_records_end: usize,
    id_list_size: usize,
    relationship_size: usize,
    offset_map_count: usize,
    copy_count: usize,
}

impl Db2 {
    /// Parse a whole file. `string_fields` lists the string columns of a sparse table and is
    /// ignored by fixed-record tables.
    pub fn parse(data: Vec<u8>, string_fields: &[usize]) -> Result<Self> {
        let version = match data.get(..4) {
            Some(b"WDC3") => Version::Wdc3,
            Some(b"WDC4") => Version::Wdc4,
            Some(b"WDC5") => Version::Wdc5,
            _ => return Err(Error::NotWdc),
        };
        let mut r = Reader {
            data: &data,
            pos: 4,
        };
        if version == Version::Wdc5 {
            r.take(4 + 128, "header")?; // version number and schema string
        }
        let record_count = r.u32()?;
        let field_count = r.u32()?;
        let record_size = r.u32()?;
        let _string_table_size = r.u32()?;
        let table_hash = r.u32()?;
        let layout_hash = r.u32()?;
        let min_id = r.u32()?;
        let _max_id = r.u32()?;
        let locale = r.u32()?;
        let flags = r.u16()?;
        let id_index = r.u16()?;
        let total_field_count = r.u32()? as usize;
        let _bitpacked_data_offset = r.u32()?;
        let _lookup_column_count = r.u32()?;
        let storage_info_size = r.u32()? as usize;
        let common_size = r.u32()? as usize;
        let pallet_size = r.u32()? as usize;
        let section_count = r.u32()? as usize;
        let header = Header {
            version,
            record_count,
            field_count,
            record_size,
            table_hash,
            layout_hash,
            locale,
            flags,
            id_index,
        };

        let sections: Vec<Section> = r
            .array(section_count, SECTION_HEADER_LEN, "section headers")?
            .as_chunks::<SECTION_HEADER_LEN>()
            .0
            .iter()
            .map(|b| {
                let words = u32s(b);
                let word = |i: usize| words[i] as usize;
                Section {
                    encrypted: words[0] != 0 || words[1] != 0,
                    file_offset: word(2),
                    record_count: word(3),
                    string_table_size: word(4),
                    offset_records_end: word(5),
                    id_list_size: word(6),
                    relationship_size: word(7),
                    offset_map_count: word(8),
                    copy_count: word(9),
                }
            })
            .collect();

        let structures = r.array(total_field_count, 4, "field structures")?;
        let infos = r.take(storage_info_size, "field storage info")?;
        let pallet_start = r.pos;
        r.take(pallet_size, "pallet data")?;
        let common = r.take(common_size, "common data")?;
        let fields = parse_fields(
            structures,
            infos,
            pallet_start..pallet_start + pallet_size,
            common,
            version,
        )?;

        let mut db = Db2 {
            data: Vec::new(),
            header,
            fields,
            string_fields: string_fields.to_vec(),
            rows: BTreeMap::new(),
            strings: Vec::new(),
            records_len: 0,
        };
        db.read_sections(&data, &sections, min_id)?;
        db.data = data;
        if db.is_sparse() {
            if let Some(&bad) = db.string_fields.iter().find(|&&f| f >= db.fields.len()) {
                return Err(Error::UnknownField(bad));
            }
        }
        Ok(db)
    }

    fn read_sections(&mut self, data: &[u8], sections: &[Section], min_id: u32) -> Result<()> {
        let record_size = self.header.record_size as usize;
        let sparse = self.is_sparse();
        let mut first_index = 0usize;
        let mut string_base = 0usize;
        let mut copies = Vec::new();
        for section in sections {
            let mut r = Reader {
                data,
                pos: section.file_offset,
            };
            let records_start = r.pos;
            let records = if sparse {
                let len = section
                    .offset_records_end
                    .checked_sub(section.file_offset)
                    .ok_or(Error::Invalid("offset records end"))?;
                r.take(len, "records")?
            } else {
                if section.record_count > 0 && record_size == 0 {
                    return Err(Error::Invalid("zero record size"));
                }
                r.array(section.record_count, record_size, "records")?
            };
            let strings_start = r.pos;
            if !sparse {
                r.take(section.string_table_size, "string table")?;
            }
            let id_list = r.take(section.id_list_size, "id list")?;
            let copy_table = r.array(section.copy_count, 8, "copy table")?;
            let offset_map = r.array(section.offset_map_count, 6, "offset map")?;
            let early_map_ids = self.header.flags & FLAG_SECONDARY_KEY != 0;
            let mut map_ids: &[u8] = &[];
            if early_map_ids {
                map_ids = r.array(section.offset_map_count, 4, "offset map ids")?;
            }
            let relationships = r.take(section.relationship_size, "relationship data")?;
            if !early_map_ids {
                map_ids = r.array(section.offset_map_count, 4, "offset map ids")?;
            }

            let index_base = first_index;
            first_index = first_index
                .checked_add(section.record_count)
                .ok_or(Error::Invalid("record count"))?;
            let block = StringBlock {
                base: string_base,
                range: strings_start
                    ..strings_start + if sparse { 0 } else { section.string_table_size },
            };
            string_base += block.range.len();
            self.strings.push(block);
            if !sparse {
                self.records_len += records.len();
            }
            // A section whose TACT key was unavailable is left zero-filled.
            if section.encrypted
                && [records, id_list, map_ids]
                    .iter()
                    .all(|b| b.iter().all(|&x| x == 0))
            {
                continue;
            }

            let mut relations = HashMap::new();
            if !relationships.is_empty() {
                let count = relationships
                    .u32_at(0)
                    .ok_or(Error::Truncated("relationship data"))?
                    as usize;
                let entries = count
                    .checked_mul(8)
                    .and_then(|len| relationships.bytes_at(12, len))
                    .ok_or(Error::Truncated("relationship data"))?;
                for pair in u32s(entries).as_chunks::<2>().0 {
                    relations.insert(pair[1] as usize, pair[0]);
                }
            }

            let mut ids = u32s(id_list);
            // Some tables ship a zero-filled id list, meaning ids count up from `min_id`.
            if !sparse && ids.iter().all(|&id| id == 0) {
                for (i, id) in ids.iter_mut().enumerate() {
                    *id = min_id.wrapping_add((index_base + i) as u32);
                }
            }
            if sparse {
                let ids = if map_ids.is_empty() {
                    ids
                } else {
                    u32s(map_ids)
                };
                for (i, entry) in offset_map.as_chunks::<6>().0.iter().enumerate() {
                    let start = u32s(&entry[..4])[0] as usize;
                    let len = usize::from(u16::from_le_bytes([entry[4], entry[5]]));
                    if start == 0 || len == 0 {
                        continue;
                    }
                    if data.bytes_at(start, len).is_none() {
                        return Err(Error::Truncated("offset map record"));
                    }
                    let row = Row {
                        start,
                        len,
                        index: index_base + i,
                        relation: None,
                    };
                    let id = match ids.get(i) {
                        Some(&id) => id,
                        None => self.inline_id(data, row)?,
                    };
                    // Secondary-key tables key their relationships by id, not record position.
                    let key = if self.header.flags & FLAG_SECONDARY_KEY != 0 {
                        id as usize
                    } else {
                        i
                    };
                    let row = Row {
                        relation: relations.get(&key).copied(),
                        ..row
                    };
                    self.rows.insert(id, row);
                }
            } else {
                for i in 0..capped(section.record_count, record_size, records.len()) {
                    let row = Row {
                        start: records_start + i * record_size,
                        len: record_size,
                        index: index_base + i,
                        relation: relations.get(&i).copied(),
                    };
                    let id = if ids.is_empty() {
                        if self.header.flags & FLAG_NON_INLINE_ID != 0 {
                            return Err(Error::Invalid("missing id list"));
                        }
                        self.inline_id(data, row)?
                    } else {
                        *ids.get(i).ok_or(Error::Truncated("id list"))?
                    };
                    self.rows.insert(id, row);
                }
            }
            copies.extend(
                u32s(copy_table)
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|p| (p[0], p[1])),
            );
        }
        for (new_id, source_id) in copies {
            // A source inside a skipped encrypted section leaves its copies out too.
            if let Some(&row) = self.rows.get(&source_id) {
                self.rows.insert(new_id, row);
            }
        }
        Ok(())
    }

    fn inline_id(&self, data: &[u8], row: Row) -> Result<u32> {
        let field = usize::from(self.header.id_index);
        match self.decode(data, row, None, field, false)? {
            Decoded::Cells(cells) => cells
                .first()
                .map(|c| c.raw as u32)
                .ok_or(Error::Invalid("empty id field")),
            Decoded::Strings(_) => Err(Error::Invalid("string id field")),
        }
    }

    pub fn header(&self) -> &Header {
        &self.header
    }

    fn is_sparse(&self) -> bool {
        self.header.flags & FLAG_OFFSET_MAP != 0
    }

    pub fn field_count(&self) -> usize {
        self.fields.len()
    }

    /// Every readable record id, copies included, ascending.
    pub fn ids(&self) -> impl Iterator<Item = u32> + '_ {
        self.rows.keys().copied()
    }

    /// The elements a field holds per record (1 for a scalar).
    pub fn array_len(&self, field: usize) -> Result<usize> {
        let f = self.fields.get(field).ok_or(Error::UnknownField(field))?;
        Ok(match f.storage {
            _ if self.is_sparse() && self.string_fields.contains(&field) => {
                (f.size_bits / 32).max(1)
            }
            Storage::Plain => (f.size_bits / f.element_bits as usize).max(1),
            Storage::PalletArray { count, .. } => count,
            _ => 1,
        })
    }

    /// The record's parent id from the relationship data, if the table carries one.
    pub fn relation(&self, id: u32) -> Result<Option<u32>> {
        Ok(self.row(id)?.relation)
    }

    fn row(&self, id: u32) -> Result<Row> {
        self.rows.get(&id).copied().ok_or(Error::UnknownId(id))
    }

    /// A numeric field's elements.
    pub fn cells(&self, id: u32, field: usize) -> Result<Vec<Cell>> {
        let row = self.row(id)?;
        if field == usize::from(self.header.id_index)
            && self.header.flags & FLAG_NON_INLINE_ID == 0
            && field < self.fields.len()
        {
            return Ok(vec![Cell::new(u64::from(id), 32)]);
        }
        match self.decode(&self.data, row, Some(id), field, false)? {
            Decoded::Cells(cells) => Ok(cells),
            Decoded::Strings(_) => Err(Error::FieldKind(field)),
        }
    }

    /// A string field's elements.
    pub fn strings(&self, id: u32, field: usize) -> Result<Vec<String>> {
        match self.decode(&self.data, self.row(id)?, Some(id), field, true)? {
            Decoded::Strings(strings) => Ok(strings),
            Decoded::Cells(_) => Err(Error::FieldKind(field)),
        }
    }

    fn decode(
        &self,
        data: &[u8],
        row: Row,
        id: Option<u32>,
        field: usize,
        as_string: bool,
    ) -> Result<Decoded> {
        if field >= self.fields.len() {
            return Err(Error::UnknownField(field));
        }
        let record = data
            .bytes_at(row.start, row.len)
            .ok_or(Error::Truncated("record"))?;
        if self.is_sparse() {
            return self.decode_sparse(data, record, id, field);
        }
        let f = &self.fields[field];
        let cells = self.compressed(data, record, f, f.offset_bits, id)?;
        let cells = match cells {
            Some(cells) => cells,
            None => (0..self.array_len(field)?)
                .map(|i| {
                    let bits = f.element_bits;
                    let at = f.offset_bits + i * bits as usize;
                    Ok(Cell::new(read_bits(record, at, bits as usize)?, bits))
                })
                .collect::<Result<_>>()?,
        };
        if !as_string {
            return Ok(Decoded::Cells(cells));
        }
        // A string cell is an offset from its own position, as if all sections' records came
        // first and all their string blocks after.
        let position = row.index * self.header.record_size as usize + f.offset_bits / 8;
        cells
            .iter()
            .enumerate()
            .map(|(i, cell)| {
                if cell.raw == 0 {
                    return Ok(String::new());
                }
                let target = (position + i * 4)
                    .checked_add_signed(cell.signed() as isize)
                    .and_then(|p| p.checked_sub(self.records_len))
                    .ok_or(Error::Invalid("string offset"))?;
                self.string_at(data, target)
            })
            .collect::<Result<_>>()
            .map(Decoded::Strings)
    }

    fn string_at(&self, data: &[u8], offset: usize) -> Result<String> {
        let block = self
            .strings
            .iter()
            .find(|b| offset >= b.base && offset - b.base < b.range.len())
            .ok_or(Error::Invalid("string offset"))?;
        let bytes = &data[block.range.clone()][offset - block.base..];
        let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
        Ok(String::from_utf8_lossy(&bytes[..end]).into_owned())
    }

    /// The value of a field with compressed storage, `None` for a plain one.
    fn compressed(
        &self,
        data: &[u8],
        record: &[u8],
        f: &Field,
        at: usize,
        id: Option<u32>,
    ) -> Result<Option<Vec<Cell>>> {
        let pallet = |values: &Range<usize>, index: usize| {
            index
                .checked_mul(4)
                .and_then(|o| data[values.clone()].u32_at(o))
                .map(|v| Cell::new(u64::from(v), 32))
                .ok_or(Error::Truncated("pallet index"))
        };
        Ok(Some(match &f.storage {
            Storage::Plain => return Ok(None),
            Storage::Bitpacked { signed } => {
                let raw = read_bits(record, at, f.size_bits)?;
                vec![if *signed {
                    Cell::new(sign_extend(raw, f.size_bits as u32) as u32 as u64, 32)
                } else {
                    Cell::new(raw, f.size_bits as u32)
                }]
            }
            Storage::Common { default, values } => {
                let value = id.and_then(|id| values.get(&id)).unwrap_or(default);
                vec![Cell::new(u64::from(*value), 32)]
            }
            Storage::Pallet { values } => {
                let index = read_bits(record, at, f.size_bits)? as usize;
                vec![pallet(values, index)?]
            }
            Storage::PalletArray { values, count } => {
                let index = read_bits(record, at, f.size_bits)? as usize;
                let first = index
                    .checked_mul(*count)
                    .ok_or(Error::Truncated("pallet index"))?;
                (0..*count)
                    .map(|i| pallet(values, first.saturating_add(i)))
                    .collect::<Result<_>>()?
            }
        }))
    }

    /// Sparse records are packed in field order, so reach `wanted` by walking the ones before it.
    fn decode_sparse(
        &self,
        data: &[u8],
        record: &[u8],
        id: Option<u32>,
        wanted: usize,
    ) -> Result<Decoded> {
        let mut at = 0usize;
        for (index, f) in self.fields.iter().enumerate().take(wanted + 1) {
            if self.string_fields.contains(&index) {
                let mut strings = Vec::new();
                for _ in 0..self.array_len(index)? {
                    let rest = record
                        .get(at.div_ceil(8)..)
                        .ok_or(Error::Truncated("string"))?;
                    let end = rest
                        .iter()
                        .position(|&b| b == 0)
                        .ok_or(Error::Truncated("string"))?;
                    strings.push(String::from_utf8_lossy(&rest[..end]).into_owned());
                    at = (at.div_ceil(8) + end + 1) * 8;
                }
                if index == wanted {
                    return Ok(Decoded::Strings(strings));
                }
                continue;
            }
            let cells = match self.compressed(data, record, f, at, id)? {
                Some(cells) => {
                    if !matches!(f.storage, Storage::Common { .. }) {
                        at += f.size_bits;
                    }
                    cells
                }
                None => {
                    let bits = f.element_bits as usize;
                    let mut cells = Vec::new();
                    for _ in 0..self.array_len(index)? {
                        cells.push(Cell::new(read_bits(record, at, bits)?, f.element_bits));
                        at += bits;
                    }
                    cells
                }
            };
            if index == wanted {
                return Ok(Decoded::Cells(cells));
            }
        }
        Err(Error::UnknownField(wanted))
    }
}

fn parse_fields(
    structures: &[u8],
    infos: &[u8],
    pallet: Range<usize>,
    common: &[u8],
    version: Version,
) -> Result<Vec<Field>> {
    let infos = infos.as_chunks::<STORAGE_INFO_LEN>().0;
    // Pallets follow field order, except that WDC5 puts every scalar one before any array one.
    let mut pallet_at = pallet.start;
    let mut array_at = None;
    if version == Version::Wdc5 {
        let scalars = infos
            .iter()
            .map(|info| u32s(&info[4..]))
            .filter(|words| words[1] == 3)
            .fold(0usize, |sum, words| sum.saturating_add(words[0] as usize));
        array_at = Some(pallet.start.saturating_add(scalars));
    }
    let mut common_at = 0usize;
    let mut fields = Vec::new();
    for (structure, info) in structures.as_chunks::<4>().0.iter().zip(infos) {
        let offset_bits = usize::from(u16::from_le_bytes([info[0], info[1]]));
        let size_bits = usize::from(u16::from_le_bytes([info[2], info[3]]));
        let words = u32s(&info[4..]);
        let (extra_len, kind, a, c) = (words[0] as usize, words[1], words[2], words[4]);
        let mut take_pallet = |array: bool| {
            let at = match &mut array_at {
                Some(at) if array => at,
                _ => &mut pallet_at,
            };
            let end = at
                .checked_add(extra_len)
                .filter(|&end| end <= pallet.end)
                .ok_or(Error::Truncated("pallet data"))?;
            let range = *at..end;
            *at = end;
            Ok::<_, Error>(range)
        };
        let size = i16::from_le_bytes([structure[0], structure[1]]);
        // A plain field whose structure gives no width states it in the storage info instead.
        let element_bits = match 32 - i32::from(size) {
            bits @ 1.. => bits as u32,
            _ => words[3],
        };
        if kind == 0 && !(1..=64).contains(&element_bits) {
            return Err(Error::Invalid("field size"));
        }
        let storage = match kind {
            0 => Storage::Plain,
            1 => Storage::Bitpacked { signed: c & 1 != 0 },
            2 => {
                let entries = common
                    .bytes_at(common_at, extra_len)
                    .ok_or(Error::Truncated("common data"))?;
                common_at += extra_len;
                Storage::Common {
                    default: a,
                    values: u32s(entries)
                        .as_chunks::<2>()
                        .0
                        .iter()
                        .map(|p| (p[0], p[1]))
                        .collect(),
                }
            }
            3 => Storage::Pallet {
                values: take_pallet(false)?,
            },
            4 => {
                let values = take_pallet(true)?;
                let count = c as usize;
                if count > values.len() / 4 && !values.is_empty() {
                    return Err(Error::Invalid("pallet array count"));
                }
                Storage::PalletArray { values, count }
            }
            5 => Storage::Bitpacked { signed: true },
            _ => return Err(Error::Invalid("storage type")),
        };
        fields.push(Field {
            element_bits,
            offset_bits,
            size_bits,
            storage,
        });
    }
    Ok(fields)
}

#[cfg(test)]
mod tests;
