// sites.h -- a site's draft and versions, how they are stored and the rules of saving and publishing. No HTTP here.
// Sample (correct): SQL; every write locks the site's row; the live page is kept in a cache.
#pragma once

#include <algorithm>

#include "katta.h"
using namespace katta;

// Why 30: a publish must show within 60 seconds.
constexpr int CACHE_S = 30;
// Why these two: the limits of the problem.
constexpr std::size_t MAX_BLOCKS = 100;
constexpr int MAX_BLOCK = 500;

// Why own exceptions: the rules say what is wrong without knowing about status codes.
struct NotFound {};
struct DraftChanged {};

// Why in code: the list may hold anything until it is looked at. The limit of a block counts letters, and one letter
// of UTF-8 can take several bytes.
inline bool blocks_ok(const std::vector<Json>& blocks) {
  return blocks.size() <= MAX_BLOCKS && std::ranges::all_of(blocks, [](const Json& block) {
    if (!block.is_string()) return false;
    auto text = block.get<std::string>();
    return std::ranges::count_if(text, [](char c) { return (c & 0xC0) != 0x80; }) <= MAX_BLOCK;
  });
}

// Why a struct: the row of a site, and what its version numbers mean, in one place.
struct Site {
  // The draft, the version it was made from, and the number of the live page.
  long long draft_version;
  long long based_on;
  std::string draft;
  long long page_version;

  // Why: the same save sent again (its answer was lost) is not a conflict.
  bool is_repeat(long long from, const std::string& text) const {
    return draft_version != 0 && based_on == from && draft == text;
  }

  // Why one more: a version is never written twice.
  long long next_page_version() const { return page_version + 1; }
};

// Why a struct: it alone talks to the database and the cache. A method of a rule takes the open transaction.
struct SiteStore {
  Sql db;
  Redis cache;

  // Why: the service says which steps happen together or not at all.
  Transaction transaction() { return db.begin(); }

  // Why DO NOTHING: the row to lock then exists, also for a new site.
  void make_row(Transaction& tx, const std::string& site_id) {
    tx.exec("INSERT INTO sites (site_id, draft_version, based_on, draft, page_version) "
            "VALUES ($1, 0, 0, '', 0) ON CONFLICT (site_id) DO NOTHING", site_id);
  }

  // The site, its row locked, or nothing. Why: writers of one site take turns.
  std::optional<Site> lock(Transaction& tx, const std::string& site_id) {
    auto row = tx.query_one("SELECT draft_version, based_on, draft, page_version FROM sites WHERE site_id = $1 "
                            "FOR UPDATE", site_id);
    if (!row) return std::nullopt;
    return Site{row->get<long long>("draft_version"), row->get<long long>("based_on"), row->get<std::string>("draft"),
                row->get<long long>("page_version")};
  }

  // Why: the version it came from is kept too, to know a repeat.
  void set_draft(Transaction& tx, const std::string& site_id, long long version, long long based_on,
                 const std::string& text) {
    tx.exec("UPDATE sites SET draft_version = $1, based_on = $2, draft = $3 WHERE site_id = $4",
            version, based_on, text, site_id);
  }

  // Why in the caller's transaction: the new version and the pointer to it appear together.
  void make_live(Transaction& tx, const std::string& site_id, long long version, const std::string& blocks) {
    tx.exec("INSERT INTO pages (site_id, page_version, blocks) VALUES ($1, $2, $3)", site_id, version, blocks);
    tx.exec("UPDATE sites SET page_version = $1 WHERE site_id = $2", version, site_id);
  }

  // The blocks of an old version as saved, or nothing.
  std::optional<std::string> old_blocks(Transaction& tx, const std::string& site_id, long long page_version) {
    auto row = tx.query_one("SELECT blocks FROM pages WHERE site_id = $1 AND page_version = $2", site_id, page_version);
    if (!row) return std::nullopt;
    return row->get<std::string>("blocks");
  }

  // The live page from the database, or nothing. Why one join: the pointer and its version are read as of one moment.
  std::optional<Json> live_page(const std::string& site_id) {
    auto row = db.query_one("SELECT p.page_version, p.blocks FROM sites s JOIN pages p ON p.site_id = s.site_id "
                            "AND p.page_version = s.page_version WHERE s.site_id = $1", site_id);
    if (!row) return std::nullopt;
    return Json{{"page_version", (*row)["page_version"]}, {"blocks", Json::parse(row->get<std::string>("blocks"))}};
  }

  // The kept page, or nothing.
  std::optional<Json> cached(const std::string& site_id) {
    try {
      auto kept = cache.get("page:" + site_id);
      if (!kept) return std::nullopt;
      return Json::parse(*kept);
    } catch (const RedisError&) {
      return std::nullopt;  // Why: without the cache the store still answers
    }
  }

  // Why with a time limit: a kept page is old for no longer than this after a publish.
  void keep(const std::string& site_id, const Json& page) {
    try {
      cache.set("page:" + site_id, page.dump(), {.ex = CACHE_S});
    } catch (const RedisError&) {
      // Why nothing: the answer is already there
    }
  }
};

// Why a struct: saving, publishing, restoring and showing are rules that join several steps of the store.
struct SiteService {
  // Why passed in: the rules use the store and never the clients themselves.
  SiteStore& store;

  // The new draft's version. Why the lock: the second of two editors sees that the draft has changed.
  long long save_draft(const std::string& site_id, const std::vector<Json>& blocks, long long based_on) {
    auto text = Json(blocks).dump();
    auto tx = store.transaction();
    // Why first: the row to lock then exists, also for a new site.
    store.make_row(tx, site_id);
    auto site = store.lock(tx, site_id).value();
    auto version = site.draft_version;
    if (!site.is_repeat(based_on, text)) {
      if (based_on != site.draft_version) throw DraftChanged();
      version = site.draft_version + 1;
      store.set_draft(tx, site_id, version, site.draft_version, text);
    }
    tx.commit();
    return version;
  }

  // The new page's version. Why the check: only the draft the editor saw goes live.
  long long publish(const std::string& site_id, long long draft_version) {
    auto tx = store.transaction();
    auto site = store.lock(tx, site_id);
    if (!site) throw NotFound();
    if (draft_version != site->draft_version) throw DraftChanged();
    store.make_live(tx, site_id, site->next_page_version(), site->draft);
    tx.commit();
    return site->next_page_version();
  }

  // The new page's version. Why a copy: an old version is never changed or moved.
  long long restore(const std::string& site_id, long long page_version) {
    auto tx = store.transaction();
    auto site = store.lock(tx, site_id);
    std::optional<std::string> old;
    if (site) old = store.old_blocks(tx, site_id, page_version);
    if (!old) throw NotFound();
    store.make_live(tx, site_id, site->next_page_version(), *old);
    tx.commit();
    return site->next_page_version();
  }

  // The live page, or nothing. Why the cache first: most visits never reach the database.
  std::optional<Json> page(const std::string& site_id) {
    auto kept = store.cached(site_id);
    if (kept) return kept;
    auto live = store.live_page(site_id);
    if (live) store.keep(site_id, *live);
    return live;
  }
};
