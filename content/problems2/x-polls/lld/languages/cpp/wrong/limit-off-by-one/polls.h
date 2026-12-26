// polls.h -- what a poll allows, how votes are stored and counted and the rule for one vote. No HTTP here.
#pragma once

#include <algorithm>
#include <set>

#include "katta.h"
using namespace katta;

// Why: the poll never changes; the result may be 5 seconds old.
inline constexpr int POLL_S = 3600;
inline constexpr int RESULT_S = 3;
// Why 64: about 30,000 votes a second land on one poll; each row then takes a few hundred.
inline constexpr int PARTS = 64;

// Why own exceptions: the rules say what is wrong without knowing about status codes.
struct NotFound {};
struct InvalidOption {};
struct Closed {};
struct AlreadyVoted {};

// Why: the number of letters; a letter outside English is several bytes of which only the first counts.
inline std::size_t letters(const std::string& text) {
  return std::count_if(text.begin(), text.end(), [](char c) { return (c & 0xC0) != 0x80; });
}

// Why a struct: the options and the closing time decide which votes count and how the result reads.
struct Poll {
  std::vector<std::string> options;
  double closes;

  // Why every item is checked: the front door does not type the items of the list.
  static bool allowed(const std::vector<Json>& items, long long minutes) {
    // The flaw: 10 options are allowed, but they are refused here.
    if (items.size() < 2 || items.size() >= 10 || minutes < 1 || minutes > 1440) return false;
    std::set<std::string> seen;
    for (const Json& item : items) {
      if (!item.is_string()) return false;
      std::string option = item.get<std::string>();
      if (option.empty() || letters(option) > 50 || !seen.insert(option).second) return false;
    }
    return true;
  }

  // The number of the option. Why the server's clock: a few milliseconds at the close hurt nobody.
  int number_of(const std::string& option) const {
    auto found = std::find(options.begin(), options.end(), option);
    if (found == options.end()) throw InvalidOption{};
    if (now_ms() / 1000.0 >= closes) throw Closed{};
    return static_cast<int>(found - options.begin());
  }

  // The result in the order of the poll. Why the test: an option nobody chose has no row.
  Json result(const Json& counts) const {
    Json votes = Json::array();
    long long total = 0;
    for (std::size_t i = 0; i < options.size(); ++i) {
      long long count = counts.value(std::to_string(i), 0LL);
      votes.push_back({{"option", options[i]}, {"count", count}});
      total += count;
    }
    return {{"votes", votes}, {"total", total}};
  }
};

// Why a class: it alone talks to the database and the cache.
class PollStore {
 public:
  // Why passed in: the server makes the clients; the store only uses them.
  PollStore(Sql& db, Redis& cache) : db_(db), cache_(cache) {}

  // The value from the cache, or `make()` kept there. Why a failing cache is passed over: the store has the answer.
  template <class Make> std::optional<Json> cached(const std::string& name, Make make, int seconds) {
    try {
      auto kept = cache_.get(name);
      if (kept) return Json::parse(*kept);
    } catch (const RedisError&) {
      // Why nothing to do: the store is asked next.
    }
    std::optional<Json> value = make();
    if (value) {
      try {
        cache_.set(name, value->dump(), {.ex = seconds});
      } catch (const RedisError&) {
        // Why nothing to do: the next request reads the store.
      }
    }
    return value;
  }

  // Why the options as JSON text: they are only ever read together.
  void add_poll(const std::string& poll_id, const std::string& question, const Poll& poll) {
    db_.exec("INSERT INTO polls (poll_id, question, options, closes) VALUES ($1, $2, $3, $4)",
             poll_id, question, Json(poll.options).dump(), poll.closes);
  }

  // The poll from the database, if there is one.
  std::optional<Json> load_poll(const std::string& poll_id) {
    auto row = db_.query_one("SELECT options, closes FROM polls WHERE poll_id = $1", poll_id);
    if (!row) return std::nullopt;
    return Json{{"options", Json::parse(row->get<std::string>("options"))}, {"closes", (*row)["closes"]}};
  }

  // The poll, or NotFound. Why it may be kept for an hour: a poll never changes.
  Poll poll_of(const std::string& poll_id) {
    auto found = cached("poll:" + poll_id, [&] { return load_poll(poll_id); }, POLL_S);
    if (!found) throw NotFound{};
    return {(*found)["options"].get<std::vector<std::string>>(), (*found)["closes"].get<double>()};
  }

  // False if the person voted before. Why one transaction: the vote and its count change together, or not at all.
  bool add_vote(const std::string& poll_id, const std::string& person_id, int number) {
    int part = static_cast<int>(std::stoul(sha256(person_id).substr(0, 4), nullptr, 16) % PARTS);
    auto tx = db_.begin();
    auto row = tx.query_one("INSERT INTO votes (poll_id, person_id, number) VALUES ($1, $2, $3) "
                            "ON CONFLICT (poll_id, person_id) DO NOTHING RETURNING number",
                            poll_id, person_id, number);
    if (!row) return false;
    tx.exec("INSERT INTO counts (poll_id, number, part, n) VALUES ($1, $2, $3, 1) "
            "ON CONFLICT (poll_id, number, part) DO UPDATE SET n = counts.n + 1", poll_id, number, part);
    tx.commit();
    return true;
  }

  // {option number as text: votes}. Why the database adds up: at most 64 rows for each option.
  Json counts_of(const std::string& poll_id) {
    Json counts = Json::object();
    for (const Row& row : db_.query("SELECT number, SUM(n) FROM counts WHERE poll_id = $1 GROUP BY number", poll_id))
      counts[std::to_string(row.get<int>(0))] = row.get<long long>(1);
    return counts;
  }

  // Why 3 seconds: inside the 5 the result may be old, and the television poll is summed once, not on each look.
  Json kept_counts(const std::string& poll_id) {
    return *cached("result:" + poll_id, [&] { return std::optional<Json>(counts_of(poll_id)); }, RESULT_S);
  }

 private:
  Sql& db_;
  Redis& cache_;
};

// Why a class: a vote and a result are rules that join several steps of the store.
class PollService {
 public:
  // Why passed in: the rules use the store and never the clients themselves.
  explicit PollService(PollStore& store) : store_(store) {}

  // Why the store says whether it is the first vote: two devices can ask at the same moment.
  void vote(const std::string& poll_id, const std::string& person_id, const std::string& option) {
    int number = store_.poll_of(poll_id).number_of(option);
    if (!store_.add_vote(poll_id, person_id, number)) throw AlreadyVoted{};
  }

  // Why the poll first: it names the options, also those nobody chose.
  Json result(const std::string& poll_id) {
    Poll poll = store_.poll_of(poll_id);
    return poll.result(store_.kept_counts(poll_id));
  }

 private:
  PollStore& store_;
};
