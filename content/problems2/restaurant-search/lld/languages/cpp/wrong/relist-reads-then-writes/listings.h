// listings.h -- what both search servers share: how listings are stored, cached, searched and announced, and the
// rules. No HTTP here.
#pragma once

#include <set>
#include <sstream>

#include "katta.h"
using namespace katta;

// Why 45 seconds: an answer may be a minute behind the listings, and the index is some seconds behind already.
inline constexpr int ANSWER_SECONDS = 45;
// Why 10,000: every match is listed, and this is the most one search may ask a search engine for.
inline constexpr int ALL_MATCHES = 10000;

// Why one function: queries and dish names are compared in lower case with single spaces.
inline std::string clean(const std::string& text) {
  std::istringstream words(text);
  std::string out;
  for (std::string word; words >> word;) {
    for (char& c : word) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    out += (out.empty() ? "" : " ") + word;
  }
  return out;
}

// Why a class: it alone talks to the database, so every query is in one place.
class ListingStore {
 public:
  // Why passed in: each server makes its own client; the store only uses it.
  explicit ListingStore(Sql& db) : db_(db) {}

  // is_open of the saved listing.
  bool save(const std::string& restaurant_id, const std::string& name, const std::string& area, long long eta_minutes,
            const std::set<std::string>& dishes) {
    // The flaw: is_open is read first and written back, so a close in between is undone.
    auto before = db_.query_one("SELECT is_open FROM restaurants WHERE id = $1", restaurant_id);
    std::string menu = Json(std::vector<std::string>(dishes.begin(), dishes.end())).dump();
    auto row = !before
        ? db_.query_one("INSERT INTO restaurants (id, name, area, eta_minutes, dishes) VALUES ($1, $2, $3, $4, $5) "
                        "RETURNING is_open", restaurant_id, name, area, eta_minutes, menu)
        : db_.query_one("UPDATE restaurants SET name = $1, area = $2, eta_minutes = $3, dishes = $4, is_open = $5 "
                        "WHERE id = $6 RETURNING is_open",
                        name, area, eta_minutes, menu, before->get<bool>("is_open"), restaurant_id);
    return row->get<bool>("is_open");
  }

  // The restaurant's dishes, or nothing if it was never listed.
  std::optional<Json> set_open(const std::string& restaurant_id, bool is_open) {
    // Why one update: it changes only a restaurant that exists, so a missing row means it was never listed.
    auto row = db_.query_one("UPDATE restaurants SET is_open = $1 WHERE id = $2 RETURNING dishes",
                             is_open, restaurant_id);
    if (!row) return std::nullopt;
    return Json::parse(row->get<std::string>("dishes"));
  }

 private:
  Sql& db_;
};

// Why a class: it alone talks to the cache, and a cache that cannot be reached never fails a search.
class SearchCache {
 public:
  // Why passed in: each server makes its own client.
  explicit SearchCache(Redis& cache) : cache_(cache) {}

  // The kept answer, if there is one. Why a miss on failure: the search engine still answers.
  std::optional<Json> get(const std::string& key) {
    try {
      auto kept = cache_.get(key);
      if (kept) return Json::parse(*kept);
    } catch (const RedisUnavailable&) {
      // Why nothing to do: it counts as a miss.
    }
    return std::nullopt;
  }

  // Why: the cache only saves the next search, so a failure to fill it is not the caller's problem.
  void keep(const std::string& key, const Json& results) {
    try {
      cache_.set(key, results.dump(), {.ex = ANSWER_SECONDS});
    } catch (const RedisUnavailable&) {
      // Why nothing to do: the answer comes from the search engine anyway.
    }
  }

 private:
  Redis& cache_;
};

// Why a class: a search joins the cache and the search engine.
class Finder {
 public:
  // Why passed in: the server makes the clients.
  Finder(Search& index, SearchCache& cache) : index_(index), cache_(cache) {}

  // The matches. Why cache first: many customers of an area search for the same words.
  Json restaurants(const std::string& words, const std::string& area) {
    // Why both in the key: the same words find other restaurants in another area.
    std::string key = "search:" + Json::array({area, words}).dump();
    auto kept = cache_.get(key);
    if (kept) return *kept;
    Json results = find(words, area);
    cache_.keep(key, results);
    return results;
  }

 private:
  // Why one query: every match has the word; a whole dish scores above zero and so comes first.
  Json find(const std::string& words, const std::string& area) {
    Json filter = Json::array({Json{{"term", Json{{"area", area}}}}, Json{{"term", Json{{"open", true}}}},
                               Json{{"term", Json{{"words", words}}}}});
    Json should = Json::array({Json{{"term", Json{{"dishes", words}}}}});
    Json body = {
        {"size", ALL_MATCHES},
        {"_source", Json::array({"rid", "name", "eta"})},
        {"query", Json{{"bool", Json{{"filter", filter}, {"should", should}}}}},
        {"sort", Json::array({Json{{"_score", "desc"}}, Json{{"eta", "asc"}}, Json{{"name", "asc"}},
                              Json{{"rid", "asc"}}})},
    };
    Json results = Json::array();
    Json answer = index_.search("restaurants", body);
    for (const Json& hit : answer["hits"]["hits"]) {
      const Json& source = hit["_source"];
      results.push_back({{"restaurant_id", source["rid"]}, {"name", source["name"]}, {"eta_minutes", source["eta"]}});
    }
    return results;
  }

  Search& index_;
  SearchCache& cache_;
};

// Why a class: it alone talks to the queue, and writes the message the indexer reads.
class IndexJobs {
 public:
  // Why passed in: each server makes its own client.
  explicit IndexJobs(Queue& queue) : queue_(queue) {}

  // Why only the id: the indexer reads what the database holds then.
  void publish(const std::string& restaurant_id) { queue_.send({{"restaurant_id", restaurant_id}}); }

 private:
  Queue& queue_;
};
