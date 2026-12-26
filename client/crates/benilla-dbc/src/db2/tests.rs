use super::*;

/// One field: `size` as in the field structure, then the storage info words.
#[derive(Clone, Copy)]
struct F {
    size: i16,
    offset_bits: u16,
    size_bits: u16,
    extra: u32,
    kind: u32,
    a: u32,
    c: u32,
}

fn plain(offset_bits: u16, width: u16, count: u16) -> F {
    F {
        size: 32 - width as i16,
        offset_bits,
        size_bits: width * count,
        extra: 0,
        kind: 0,
        a: 0,
        c: 0,
    }
}

fn packed(kind: u32, offset_bits: u16, size_bits: u16) -> F {
    F {
        kind,
        size_bits,
        ..plain(offset_bits, 32, 1)
    }
}

#[derive(Default, Clone)]
struct S {
    tact_key: u64,
    record_count: u32,
    records: Vec<u8>,
    strings: Vec<u8>,
    ids: Vec<u32>,
    copies: Vec<[u32; 2]>,
    /// (record length) per offset-map entry; offsets are filled in by the builder.
    map_lens: Vec<u16>,
    map_ids: Vec<u32>,
    relations: Vec<[u32; 2]>,
}

struct T {
    magic: &'static [u8; 4],
    flags: u16,
    record_size: u32,
    fields: Vec<F>,
    pallet: Vec<u32>,
    common: Vec<u32>,
    sections: Vec<S>,
}

fn le(values: &[u32]) -> Vec<u8> {
    values.iter().flat_map(|v| v.to_le_bytes()).collect()
}

impl T {
    fn build(&self) -> Vec<u8> {
        let mut out = self.magic.to_vec();
        if self.magic == b"WDC5" {
            out.extend(le(&[5]));
            out.extend([b's'; 128]);
        }
        let records: u32 = self.sections.iter().map(|s| s.record_count).sum();
        let fields = self.fields.len() as u32;
        out.extend(le(&[records, fields, self.record_size, 0, 0xAABB, 0xCCDD]));
        out.extend(le(&[0, 0, 0]));
        out.extend(self.flags.to_le_bytes());
        out.extend(0u16.to_le_bytes()); // id index
        out.extend(le(&[
            fields,
            0,
            0,
            fields * 24,
            self.common.len() as u32 * 4,
            self.pallet.len() as u32 * 4,
            self.sections.len() as u32,
        ]));
        let headers_at = out.len();
        out.resize(headers_at + 40 * self.sections.len(), 0);
        for f in &self.fields {
            out.extend(f.size.to_le_bytes());
            out.extend((f.offset_bits / 8).to_le_bytes());
        }
        for f in &self.fields {
            out.extend(f.offset_bits.to_le_bytes());
            out.extend(f.size_bits.to_le_bytes());
            out.extend(le(&[f.extra, f.kind, f.a, 0, f.c]));
        }
        out.extend(le(&self.pallet));
        out.extend(le(&self.common));
        for (i, s) in self.sections.iter().enumerate() {
            let file_offset = out.len() as u32;
            out.extend(&s.records);
            let records_end = out.len() as u32;
            out.extend(&s.strings);
            out.extend(le(&s.ids));
            out.extend(le(s.copies.as_flattened()));
            let mut at = file_offset;
            for &len in &s.map_lens {
                out.extend(le(&[at]));
                out.extend(len.to_le_bytes());
                at += u32::from(len);
            }
            let relation_start = out.len();
            if self.flags & FLAG_SECONDARY_KEY != 0 {
                out.extend(le(&s.map_ids));
            }
            let before = out.len();
            if !s.relations.is_empty() {
                out.extend(le(&[s.relations.len() as u32, 0, 0]));
                out.extend(le(s.relations.as_flattened()));
            }
            let relation_size = (out.len() - before) as u32;
            if self.flags & FLAG_SECONDARY_KEY == 0 {
                out.extend(le(&s.map_ids));
            }
            assert!(out.len() >= relation_start);
            let header = le(&[
                s.tact_key as u32,
                (s.tact_key >> 32) as u32,
                file_offset,
                s.record_count,
                s.strings.len() as u32,
                records_end,
                s.ids.len() as u32 * 4,
                relation_size,
                s.map_lens.len() as u32,
                s.copies.len() as u32,
            ]);
            out[headers_at + 40 * i..headers_at + 40 * (i + 1)].copy_from_slice(&header);
        }
        out
    }
}

fn unsigned(db: &Db2, id: u32, field: usize) -> Vec<u64> {
    db.cells(id, field)
        .unwrap()
        .iter()
        .map(|c| c.unsigned())
        .collect()
}

fn signed(db: &Db2, id: u32, field: usize) -> Vec<i64> {
    db.cells(id, field)
        .unwrap()
        .iter()
        .map(|c| c.signed())
        .collect()
}

/// Two sections of one record each: a string, an i16 pair, a float and a u64.
fn plain_table(magic: &'static [u8; 4]) -> T {
    let record = |string: u32, pair: [i16; 2], float: f32, big: u64| {
        let mut r = le(&[string]);
        r.extend(pair.iter().flat_map(|v| v.to_le_bytes()));
        r.extend(float.to_le_bytes());
        r.extend(big.to_le_bytes());
        r
    };
    // Records total 40 bytes, so the string blocks begin at virtual position 40: "a\0" then "bee\0".
    T {
        magic,
        flags: FLAG_NON_INLINE_ID,
        record_size: 20,
        fields: vec![
            plain(0, 32, 1),
            plain(32, 16, 2),
            plain(64, 32, 1),
            plain(96, 64, 1),
        ],
        pallet: vec![],
        common: vec![],
        sections: vec![
            S {
                record_count: 1,
                records: record(40, [-2, 7], 1.5, u64::MAX - 1),
                strings: b"a\0".to_vec(),
                ids: vec![10],
                copies: vec![[11, 10], [12, 20]],
                relations: vec![[99, 0]],
                ..S::default()
            },
            S {
                record_count: 1,
                records: record(42 - 20, [3, 4], -2.0, 5),
                strings: b"bee\0".to_vec(),
                ids: vec![20],
                ..S::default()
            },
        ],
    }
}

#[test]
fn plain_fields_strings_copies_and_relations_in_every_version() {
    for (magic, version) in [
        (b"WDC3", Version::Wdc3),
        (b"WDC4", Version::Wdc4),
        (b"WDC5", Version::Wdc5),
    ] {
        let db = Db2::parse(plain_table(magic).build(), &[]).unwrap();
        assert_eq!(db.header().version, version);
        assert_eq!(db.header().table_hash, 0xAABB);
        assert_eq!(db.header().layout_hash, 0xCCDD);
        assert_eq!(db.ids().collect::<Vec<_>>(), [10, 11, 12, 20]);
        assert_eq!(db.strings(10, 0).unwrap(), ["a"]);
        assert_eq!(db.strings(20, 0).unwrap(), ["bee"]);
        assert_eq!(db.strings(11, 0).unwrap(), ["a"]);
        assert_eq!(db.strings(12, 0).unwrap(), ["bee"]);
        assert_eq!(db.array_len(1).unwrap(), 2);
        assert_eq!(signed(&db, 10, 1), [-2, 7]);
        assert_eq!(unsigned(&db, 10, 1), [0xFFFE, 7]);
        assert_eq!(db.cells(20, 2).unwrap()[0].float(), -2.0);
        assert_eq!(unsigned(&db, 10, 3), [u64::MAX - 1]);
        assert_eq!(db.relation(10).unwrap(), Some(99));
        assert_eq!(db.relation(11).unwrap(), Some(99));
        assert_eq!(db.relation(20).unwrap(), None);
        assert_eq!(db.cells(13, 0), Err(Error::UnknownId(13)));
        assert_eq!(db.cells(10, 4), Err(Error::UnknownField(4)));
    }
}

#[test]
fn a_zeroed_encrypted_section_is_skipped_but_still_counts_for_strings() {
    let mut table = plain_table(b"WDC4");
    let hidden = &mut table.sections[0];
    hidden.tact_key = 1;
    hidden.records = vec![0; 20];
    hidden.ids = vec![0];
    let db = Db2::parse(table.build(), &[]).unwrap();
    assert_eq!(db.ids().collect::<Vec<_>>(), [20]);
    assert_eq!(db.strings(20, 0).unwrap(), ["bee"]);

    // With the key applied the data is not zero and the section reads normally.
    let mut table = plain_table(b"WDC4");
    table.sections[0].tact_key = 1;
    let db = Db2::parse(table.build(), &[]).unwrap();
    assert_eq!(db.strings(10, 0).unwrap(), ["a"]);
}

#[test]
fn compressed_storage_kinds() {
    // Inline id (8 bits), signed 5 bits, pallet index 2, pallet-array index 1, unsigned 5 bits.
    let bits = |id: u32, s: u32, p: u32, a: u32, u: u32| {
        le(&[id | (s << 8) | (p << 13) | (a << 15) | (u << 16)])
    };
    let mut records = bits(1, 0b11101, 2, 1, 30);
    records.extend(bits(2, 4, 0, 0, 1));
    let mut pallet_field = packed(3, 13, 2);
    pallet_field.extra = 12;
    let mut array_field = packed(4, 15, 1);
    array_field.extra = 16;
    array_field.c = 2;
    let mut common_field = packed(2, 0, 0);
    common_field.extra = 8;
    common_field.a = 1000;
    let table = T {
        magic: b"WDC3",
        flags: 0,
        record_size: 4,
        fields: vec![
            packed(1, 0, 8),
            packed(5, 8, 5),
            pallet_field,
            array_field,
            common_field,
            packed(1, 16, 5),
        ],
        pallet: vec![100, 200, u32::MAX, 1, 2, 3, 4],
        common: vec![2, 2000],
        sections: vec![S {
            record_count: 2,
            records,
            copies: vec![[7, 2]],
            ..S::default()
        }],
    };
    let db = Db2::parse(table.build(), &[]).unwrap();
    assert_eq!(db.ids().collect::<Vec<_>>(), [1, 2, 7]);
    assert_eq!(unsigned(&db, 7, 0), [7]);
    assert_eq!(signed(&db, 1, 1), [-3]);
    assert_eq!(signed(&db, 2, 1), [4]);
    assert_eq!(signed(&db, 1, 2), [-1]);
    assert_eq!(unsigned(&db, 1, 2), [u64::from(u32::MAX)]);
    assert_eq!(unsigned(&db, 2, 2), [100]);
    assert_eq!(db.array_len(3).unwrap(), 2);
    assert_eq!(unsigned(&db, 1, 3), [3, 4]);
    assert_eq!(unsigned(&db, 2, 3), [1, 2]);
    assert_eq!(unsigned(&db, 1, 4), [1000]);
    assert_eq!(unsigned(&db, 2, 4), [2000]);
    assert_eq!(unsigned(&db, 7, 4), [1000]);
    assert_eq!(unsigned(&db, 1, 5), [30]);
}

fn sparse_table(flags: u16) -> T {
    let record = |name: &str, value: u16, tail: &str| {
        let mut r = name.as_bytes().to_vec();
        r.push(0);
        r.extend(value.to_le_bytes());
        r.extend(tail.as_bytes());
        r.push(0);
        r
    };
    let first = record("hi", 513, "x");
    let second = record("longer", 2, "");
    T {
        magic: b"WDC5",
        flags: FLAG_OFFSET_MAP | FLAG_NON_INLINE_ID | flags,
        record_size: 0,
        fields: vec![plain(0, 32, 1), plain(32, 16, 1), plain(48, 32, 1)],
        pallet: vec![],
        common: vec![],
        sections: vec![S {
            record_count: 2,
            map_lens: vec![first.len() as u16, second.len() as u16],
            records: [first, second].concat(),
            ids: vec![5, 6],
            map_ids: vec![5, 6],
            relations: vec![[
                77,
                if flags & FLAG_SECONDARY_KEY != 0 {
                    6
                } else {
                    1
                },
            ]],
            ..S::default()
        }],
    }
}

#[test]
fn a_zero_filled_id_list_counts_up_from_min_id() {
    let mut table = plain_table(b"WDC3");
    for section in &mut table.sections {
        section.ids = vec![0];
        section.copies.clear();
    }
    let db = Db2::parse(table.build(), &[]).unwrap();
    assert_eq!(db.ids().collect::<Vec<_>>(), [0, 1]);
}

#[test]
fn sparse_records_read_inline_strings() {
    for flags in [0, FLAG_SECONDARY_KEY] {
        let db = Db2::parse(sparse_table(flags).build(), &[0, 2]).unwrap();
        assert_eq!(db.ids().collect::<Vec<_>>(), [5, 6]);
        assert_eq!(db.strings(5, 0).unwrap(), ["hi"]);
        assert_eq!(unsigned(&db, 5, 1), [513]);
        assert_eq!(db.strings(5, 2).unwrap(), ["x"]);
        assert_eq!(db.strings(6, 0).unwrap(), ["longer"]);
        assert_eq!(unsigned(&db, 6, 1), [2]);
        assert_eq!(db.strings(6, 2).unwrap(), [""]);
        assert_eq!(db.relation(6).unwrap(), Some(77));
        assert_eq!(db.cells(5, 0), Err(Error::FieldKind(0)));
        assert_eq!(db.strings(5, 1), Err(Error::FieldKind(1)));
    }
    assert!(matches!(
        Db2::parse(sparse_table(0).build(), &[3]),
        Err(Error::UnknownField(3))
    ));
}

#[test]
fn hostile_input_errors_without_panicking() {
    assert!(matches!(Db2::parse(vec![], &[]), Err(Error::NotWdc)));
    assert!(matches!(
        Db2::parse(b"WDBC".to_vec(), &[]),
        Err(Error::NotWdc)
    ));
    for (table, strings) in [
        (plain_table(b"WDC5"), &[][..]),
        (sparse_table(0), &[0, 2][..]),
    ] {
        let bytes = table.build();
        for len in 0..bytes.len() {
            assert!(Db2::parse(bytes[..len].to_vec(), strings).is_err(), "{len}");
        }
        for at in 4..bytes.len() {
            for value in [0x00, 0x7F, 0xFF] {
                let mut bad = bytes.clone();
                bad[at] = value;
                let Ok(db) = Db2::parse(bad, strings) else {
                    continue;
                };
                for id in db.ids() {
                    for field in 0..db.field_count() {
                        let _ = db.cells(id, field);
                        let _ = db.strings(id, field);
                    }
                }
            }
        }
    }
}

#[test]
fn typed_rows_read_scalars_arrays_and_strings() {
    let table = Db2Table::parse(plain_table(b"WDC4").build(), &[]).unwrap();
    assert_eq!(
        table.rows().map(|r| r.id()).collect::<Vec<_>>(),
        [10, 11, 12, 20]
    );
    let row = table.row(10).unwrap();
    assert_eq!(row.parent().unwrap(), Some(99));
    assert_eq!(row.string(0).unwrap(), "a");
    assert_eq!(row.u16(1).unwrap(), 0xFFFE);
    assert_eq!(row.i32(1).unwrap(), -2);
    assert_eq!(row.array::<i32>(1).unwrap(), [-2, 7]);
    assert_eq!(row.u8(1).unwrap(), 0xFE);
    assert_eq!(row.u32(3), Err(Error::OutOfRange(3)));
    let row = table.row(20).unwrap();
    assert_eq!(row.u8(1).unwrap(), 3);
    assert_eq!(row.u32(1).unwrap(), 3);
    assert_eq!(row.array::<u16>(1).unwrap(), [3, 4]);
    assert_eq!(row.f32(2).unwrap(), -2.0);
    assert!(matches!(table.row(13), Err(Error::UnknownId(13))));
}

#[test]
fn narrow_reads_ignore_junk_above_a_pallet_words_width() {
    let mut field = packed(3, 0, 1);
    field.extra = 4;
    let table = T {
        magic: b"WDC4",
        flags: 0,
        record_size: 4,
        fields: vec![packed(1, 8, 8), field],
        pallet: vec![0xABCD_05A0],
        common: vec![],
        sections: vec![S {
            record_count: 1,
            records: le(&[1 << 8]),
            ..S::default()
        }],
    };
    let table = Db2Table::parse(table.build(), &[]).unwrap();
    let row = table.row(1).unwrap();
    assert_eq!(row.u16(1).unwrap(), 0x05A0);
    assert_eq!(row.u8(1).unwrap(), 0xA0);
    assert_eq!(row.u32(1).unwrap(), 0xABCD_05A0);
}

#[test]
fn wdc5_stores_scalar_pallets_before_array_pallets() {
    let mut array = packed(4, 0, 1);
    array.extra = 16;
    array.c = 2;
    let mut scalar = packed(3, 1, 1);
    scalar.extra = 8;
    let table = |magic, pallet| T {
        magic,
        flags: FLAG_NON_INLINE_ID,
        record_size: 4,
        fields: vec![array, scalar, packed(1, 8, 8)],
        pallet,
        common: vec![],
        sections: vec![S {
            record_count: 1,
            // Array index 1 and scalar index 1.
            records: le(&[0b11 | (9 << 8)]),
            ids: vec![9],
            ..S::default()
        }],
    };
    for (magic, pallet) in [
        (b"WDC5", vec![50, 60, 1, 2, 3, 4]),
        (b"WDC4", vec![1, 2, 3, 4, 50, 60]),
    ] {
        let table = table(magic, pallet);
        let db = Db2::parse(table.build(), &[]).unwrap();
        assert_eq!(unsigned(&db, 9, 0), [3, 4]);
        assert_eq!(unsigned(&db, 9, 1), [60]);
    }
}
