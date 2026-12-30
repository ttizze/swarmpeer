//! Changes to a TOML document that keep everything else as it was written.

use serde_json::Value;
use toml_edit::{Array, DocumentMut, Item, Table, TableLike, value};

/// The tables and texts at a path, as JSON, or `null` if there is nothing.
pub fn read(doc: &[u8], path: &[u8]) -> Option<Vec<u8>> {
    let doc: DocumentMut = str::from_utf8(doc).ok()?.parse().ok()?;
    let path: Vec<String> = serde_json::from_slice(path).ok()?;
    let there = path.iter().try_fold(doc.as_item(), |at, name| at.get(name)).map(json);
    serde_json::to_vec(&there).ok()
}

fn json(item: &Item) -> Value {
    let Some(table) = item.as_table_like() else { return item.as_str().into() };
    Value::Object(table.iter().map(|(name, item)| (name.to_owned(), json(item))).collect())
}

/// Put something at a path, or take away what is there. The path is a JSON list of names. What to put there is
/// JSON too, or empty. There is no result if the document is no TOML, or has no table where the path needs one.
pub fn edit(doc: &[u8], path: &[u8], new: &[u8]) -> Option<Vec<u8>> {
    let mut doc: DocumentMut = str::from_utf8(doc).ok()?.parse().ok()?;
    let path: Vec<String> = serde_json::from_slice(path).ok()?;
    let (name, way) = path.split_last()?;
    let mut table: &mut dyn TableLike = doc.as_table_mut();
    for step in way {
        table = table.entry(step).or_insert_with(|| Item::Table(quiet())).as_table_like_mut()?;
    }
    if new.is_empty() {
        table.remove(name);
    } else {
        table.insert(name, item(&serde_json::from_slice(new).ok()?)?);
    }
    let text = doc.to_string();
    Some(if text.is_empty() { "\n".into() } else { text.into() })
}

/// A table that only has other tables in it gets no line of its own.
fn quiet() -> Table {
    let mut table = Table::new();
    table.set_implicit(true);
    table
}

fn item(new: &Value) -> Option<Item> {
    Some(match new {
        Value::Object(all) => {
            let mut table = quiet();
            for (name, new) in all {
                table.insert(name, item(new)?);
            }
            Item::Table(table)
        }
        Value::Array(all) => value(all.iter().filter_map(Value::as_str).collect::<Array>()),
        Value::String(text) => value(text),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const PATH: &[u8] = br#"["servers", "ours"]"#;
    const NEW: &str = r#"{"command": "/a \"b\"", "args": ["x"], "tools": {"read": {"mode": "ok"}}}"#;

    fn changed(doc: &str, new: &str) -> String {
        String::from_utf8(edit(doc.as_bytes(), PATH, new.as_bytes()).unwrap()).unwrap()
    }

    #[test]
    fn everything_else_stays_as_it_was_written() {
        // Text in a string only looks like a table, a name may have quotes, and there may be comments anywhere.
        let before = "# mine\ntext = '''\n[servers.ours]\nx\n'''\nlist = [\n  \"a\", # one\n]\n\n[servers.\"other\"] # not ours\ncommand = 1.50\n\n[[more]]\na = 1\n# the end\n";
        let after = changed(before, NEW);
        assert!(after.contains("\n[servers.ours]\ncommand = '/a \"b\"'\nargs = [\"x\"]\n\n[servers.ours.tools.read]\nmode = \"ok\"\n"), "{after}");
        assert_eq!(changed(&after, NEW), after, "again changes nothing");
        assert_eq!(read(after.as_bytes(), PATH).unwrap(), br#"{"command":"/a \"b\"","args":null,"tools":{"read":{"mode":"ok"}}}"#);
        assert_eq!(read(before.as_bytes(), PATH).unwrap(), b"null");
        assert_eq!(changed(&after, ""), before);
        assert_eq!(changed(before, ""), before);
    }

    #[test]
    fn whatever_form_the_tables_have_ours_is_there_once() {
        for before in ["", "servers = { other = { command = \"x\" } }\n", "[\"servers\" . \"ours\"]\ncommand = \"old\"\n[servers.ours.tools.post]\nmode = \"old\"\n", "servers.ours.command = \"old\"\n"] {
            let after = changed(before, NEW);
            let doc: DocumentMut = after.parse().unwrap();
            assert_eq!(doc["servers"]["ours"]["command"].as_str(), Some("/a \"b\""), "{after}");
            assert_eq!(doc["servers"]["ours"]["tools"].as_table_like().unwrap().len(), 1, "{after}");
            assert!(!changed(&after, "").contains("ours"));
        }
        assert!(edit(b"servers = 5\n", PATH, NEW.as_bytes()).is_none() && edit(b"no toml", PATH, NEW.as_bytes()).is_none());
        assert_eq!(changed(&changed("", NEW), ""), "\n");
    }
}
