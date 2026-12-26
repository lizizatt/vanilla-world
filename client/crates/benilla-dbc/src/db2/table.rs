//! Typed row access over [`Db2`].

use super::{Cell, Db2, Error, Result};

/// A numeric type a field element can be read as.
pub trait Db2Value: Sized {
    /// `None` if the stored value does not fit. `u8` and `u16` keep the low bits, as pallet and
    /// common words are 32 bits wide whatever the column's type and may carry junk above it.
    fn from_cell(cell: Cell) -> Option<Self>;
}

macro_rules! narrow_value {
    ($($ty:ty),*) => {$(
        impl Db2Value for $ty {
            fn from_cell(cell: Cell) -> Option<Self> {
                Some(cell.unsigned() as $ty)
            }
        }
    )*};
}
narrow_value!(u8, u16);

impl Db2Value for u32 {
    fn from_cell(cell: Cell) -> Option<Self> {
        cell.unsigned().try_into().ok()
    }
}

impl Db2Value for i32 {
    fn from_cell(cell: Cell) -> Option<Self> {
        cell.signed().try_into().ok()
    }
}

impl Db2Value for f32 {
    fn from_cell(cell: Cell) -> Option<Self> {
        Some(cell.float())
    }
}

#[derive(Debug)]
pub struct Db2Table(Db2);

impl Db2Table {
    /// See [`Db2::parse`].
    pub fn parse(data: Vec<u8>, string_fields: &[usize]) -> Result<Self> {
        Db2::parse(data, string_fields).map(Self)
    }

    pub fn db2(&self) -> &Db2 {
        &self.0
    }

    pub fn row(&self, id: u32) -> Result<Db2Row<'_>> {
        self.0.row(id)?;
        Ok(Db2Row { db: &self.0, id })
    }

    /// Every readable row, ascending by id.
    pub fn rows(&self) -> impl Iterator<Item = Db2Row<'_>> {
        self.0.ids().map(|id| Db2Row { db: &self.0, id })
    }
}

/// One record. Fields are numbered as in the file, which leaves out non-inline ids and relations.
#[derive(Debug, Clone, Copy)]
pub struct Db2Row<'a> {
    db: &'a Db2,
    id: u32,
}

impl Db2Row<'_> {
    pub fn id(&self) -> u32 {
        self.id
    }

    /// The parent id from the relationship data, if any.
    pub fn parent(&self) -> Result<Option<u32>> {
        self.db.relation(self.id)
    }

    /// Every element of a numeric field.
    pub fn array<T: Db2Value>(&self, field: usize) -> Result<Vec<T>> {
        self.db
            .cells(self.id, field)?
            .into_iter()
            .map(|cell| T::from_cell(cell).ok_or(Error::OutOfRange(field)))
            .collect()
    }

    /// The first element of a numeric field.
    pub fn get<T: Db2Value>(&self, field: usize) -> Result<T> {
        self.array(field)?
            .into_iter()
            .next()
            .ok_or(Error::Invalid("empty field"))
    }

    pub fn u8(&self, field: usize) -> Result<u8> {
        self.get(field)
    }

    pub fn u16(&self, field: usize) -> Result<u16> {
        self.get(field)
    }

    pub fn u32(&self, field: usize) -> Result<u32> {
        self.get(field)
    }

    pub fn i32(&self, field: usize) -> Result<i32> {
        self.get(field)
    }

    pub fn f32(&self, field: usize) -> Result<f32> {
        self.get(field)
    }

    pub fn string(&self, field: usize) -> Result<String> {
        self.strings(field)?
            .into_iter()
            .next()
            .ok_or(Error::Invalid("empty field"))
    }

    /// Every element of a string field.
    pub fn strings(&self, field: usize) -> Result<Vec<String>> {
        self.db.strings(self.id, field)
    }
}
