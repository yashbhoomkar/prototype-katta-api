// folders.h -- entries, how they are stored and the rules for moving and deleting. No HTTP here.
// Sample (correct): SQL; a move locks the entry and the folders above the target.
#pragma once

#include <algorithm>
#include <set>

#include "katta.h"
using namespace katta;

// Why: the folder at the top has no row; it can never be moved or deleted.
inline const std::string ROOT = "root";
// Why 5: a try that lost against another change is made again; five in a row do not happen by chance.
constexpr int TRIES = 5;

// Why own exceptions: the rules say what is wrong without knowing about status codes.
struct NotFound {};
struct IntoItself {};
struct TooBusy {};

// Why: one placeholder for each value of a list in a statement, "$1, $2, $3".
inline std::string marks(std::size_t count) {
  std::string out;
  for (std::size_t i = 1; i <= count; ++i) out += (i > 1 ? ", $" : "$") + std::to_string(i);
  return out;
}

// One entry of a chain or of a page.
struct Entry {
  std::string id;
  std::string name;
  std::string kind = "";
};

// Why a struct: an entry and every folder above it answer what a move asks.
struct Chain {
  // Why nearest first: the walk upwards gives them so. Root has no row.
  std::vector<Entry> rows;

  // Why root too: it is a folder although it has no row.
  bool is_folder() const { return rows.empty() || rows.front().kind == "folder"; }

  // Why: the rows to lock, and to see whether an entry is above.
  std::vector<std::string> ids() const {
    std::vector<std::string> out;
    for (const auto& row : rows) out.push_back(row.id);
    return out;
  }

  // The path of `name` in this folder. Why built from the rows: no path is stored, so a move changes one row only.
  std::string path_of(const std::string& name) const {
    std::string out;
    for (auto row = rows.rbegin(); row != rows.rend(); ++row) out += "/" + row->name;
    return out + "/" + name;
  }
};

// Why a struct: it alone talks to the database, so every query is in one place. A method takes the connection or the
// open transaction to run in.
struct EntryStore {
  Sql db;

  // Why: the service says which steps happen together or not at all.
  Transaction transaction() { return db.begin(); }

  // The chain of an entry, or nothing if it is not there. Why one row a level: the rows hold only their own folder.
  std::optional<Chain> chain(const SqlRunner& run, std::string entry_id) {
    Chain out;
    while (entry_id != ROOT) {
      auto row = run.query_one("SELECT name, kind, parent_id FROM entries WHERE id = $1", entry_id);
      if (!row) return std::nullopt;
      out.rows.push_back({entry_id, row->get<std::string>("name"), row->get<std::string>("kind")});
      entry_id = row->get<std::string>("parent_id");
    }
    return out;
  }

  // The kind of the entry, or nothing, with its row locked. Why locked: a delete of it waits, or has already won.
  std::optional<std::string> kind_locked(Transaction& tx, const std::string& entry_id) {
    auto row = tx.query_one("SELECT kind FROM entries WHERE id = $1 FOR UPDATE", entry_id);
    if (!row) return std::nullopt;
    return row->get<std::string>("kind");
  }

  // Why: the unique index refuses a second entry of this name in the folder.
  void add(Transaction& tx, const std::string& entry_id, const std::string& folder_id, const std::string& name,
           const std::string& kind) {
    tx.exec("INSERT INTO entries (id, parent_id, name, kind) VALUES ($1, $2, $3, $4)", entry_id, folder_id, name, kind);
  }

  // Entries in name order, after the name `after` if given. Why: the unique index serves them in order.
  std::vector<Entry> page(const std::string& folder_id, const std::optional<std::string>& after, int limit) {
    std::string query = "SELECT id, name FROM entries WHERE parent_id = $1 ";
    std::vector<Json> values = {folder_id};
    if (after) {
      query += "AND name > $2 ";
      values.push_back(*after);
    }
    values.push_back(limit);
    query += "ORDER BY name LIMIT $" + std::to_string(values.size());
    std::vector<Entry> out;
    for (const auto& row : db.query(query, values)) {
      out.push_back({row.get<std::string>("id"), row.get<std::string>("name")});
    }
    return out;
  }

  // The ids that are there, locked. Why in the order of their ids: two moves then wait for each other and never
  // block each other for good.
  std::vector<std::string> lock(Transaction& tx, const std::vector<Json>& ids) {
    std::vector<std::string> out;
    auto query = "SELECT id FROM entries WHERE id IN (" + marks(ids.size()) + ") ORDER BY id FOR UPDATE";
    for (const auto& row : tx.query(query, ids)) out.push_back(row.get<std::string>("id"));
    return out;
  }

  // Why one row: what is below a folder moves with it.
  void put_into(Transaction& tx, const std::string& entry_id, const std::string& folder_id, const std::string& name) {
    tx.exec("UPDATE entries SET parent_id = $1, name = $2 WHERE id = $3", folder_id, name, entry_id);
  }

  // Why locked: nothing can be added into a folder while it is deleted.
  bool exists_locked(Transaction& tx, const std::string& entry_id) {
    return tx.query_one("SELECT id FROM entries WHERE id = $1 FOR UPDATE", entry_id).has_value();
  }

  // Deletes the locked entry and all below it, and counts them. Why level by level: one statement for a whole level,
  // and a folder is locked before its entries are listed, so nothing can be added unseen.
  int remove_below(Transaction& tx, const std::string& entry_id) {
    std::vector<Json> level = {entry_id};
    int count = 0;
    while (!level.empty()) {
      auto in = "(" + marks(level.size()) + ")";
      std::vector<Json> below;
      for (const auto& row : tx.query("SELECT id FROM entries WHERE parent_id IN " + in + " FOR UPDATE", level)) {
        below.push_back(row.get<std::string>("id"));
      }
      count += tx.exec("DELETE FROM entries WHERE id IN " + in, level);
      level = below;
    }
    return count;
  }
};

// Why a struct: making, listing, moving and deleting are rules that join several steps of the store.
struct FolderService {
  // Why passed in: the rules use the store and never the database itself.
  EntryStore& store;

  // The chain of a folder. Why here: a missing folder and a file are the same answer.
  Chain folder_chain(const SqlRunner& run, const std::string& folder_id) {
    auto chain = store.chain(run, folder_id);
    if (!chain || !chain->is_folder()) throw NotFound();
    return *chain;
  }

  // The new entry's id. Why the folder's row is locked: a delete of it waits, or has already won.
  std::string create(const std::string& folder_id, const std::string& name, const std::string& kind) {
    auto entry_id = random_id();
    auto tx = store.transaction();
    if (folder_id != ROOT && store.kind_locked(tx, folder_id) != "folder") throw NotFound();
    store.add(tx, entry_id, folder_id, name, kind);
    tx.commit();
    return entry_id;
  }

  // Why the folder is checked after the page, and only for an empty one: a page with rows proves the folder is there.
  std::vector<Entry> list_page(const std::string& folder_id, const std::optional<std::string>& after, int limit) {
    auto rows = store.page(folder_id, after, limit);
    if (rows.empty()) folder_chain(store.db, folder_id);
    return rows;
  }

  // The new path, or nothing to try again. Why the folders above the target are locked: two moves cannot make a ring.
  std::optional<std::string> move_once(const std::string& entry_id, const std::string& folder_id,
                                       const std::string& name) {
    auto tx = store.transaction();
    auto above = folder_chain(tx, folder_id).ids();
    std::set<std::string> ids(above.begin(), above.end());
    ids.insert(entry_id);
    auto locked = store.lock(tx, std::vector<Json>(ids.begin(), ids.end()));
    if (std::ranges::find(locked, entry_id) == locked.end()) throw NotFound();
    // Why read again: a move may have finished between the first walk and the locks.
    auto again = folder_chain(tx, folder_id);
    std::optional<std::string> path;
    if (again.ids() == above) {
      if (std::ranges::find(above, entry_id) != above.end()) throw IntoItself();
      store.put_into(tx, entry_id, folder_id, name);
      path = again.path_of(name);
    }
    tx.commit();
    return path;
  }

  // The new path. Why tried again after a deadlock: the database ended one of two that waited for each other.
  std::string move(const std::string& entry_id, const std::string& folder_id, const std::string& name) {
    for (int attempt = 0; attempt < TRIES; ++attempt) {
      try {
        auto path = move_once(entry_id, folder_id, name);
        if (path) return *path;
      } catch (const DbUnavailable&) {
        continue;
      }
    }
    throw TooBusy();
  }

  // The number deleted. Why one transaction: everything below goes at once, or nothing does.
  int remove(const std::string& entry_id) {
    for (int attempt = 0; attempt < TRIES; ++attempt) {
      try {
        auto tx = store.transaction();
        if (!store.exists_locked(tx, entry_id)) throw NotFound();
        int count = store.remove_below(tx, entry_id);
        tx.commit();
        return count;
      } catch (const DbUnavailable&) {
        continue;
      }
    }
    throw TooBusy();
  }
};
