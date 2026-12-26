// visitors.h -- how visitors are counted with registers, how they are stored and the two questions. No HTTP here.
// Sample (wrong): Adds up the days.
#pragma once

#include <algorithm>
#include <bit>
#include <chrono>
#include <cmath>
#include <set>

#include "katta.h"
using namespace katta;

// Why two days: visits of a day end with it.
constexpr int KEEP_S = 2 * 24 * 60 * 60;
// Why 30 s: a count may be a minute old, and a screen that is loaded again then reads no store.
constexpr int ANSWER_S = 30;
// Why 16384 registers: the count is then about 1 % off, inside the 2 % of the problem, and takes 16 KB at the most.
constexpr int REGISTERS = 16384;
// Why 64 parts: a day is then at most 64 small values, so two new visitors rarely want the same one.
constexpr int PARTS = 64;
constexpr int SIZE = REGISTERS / PARTS;
// Why 4: the items of a busy page lie in 4 places, so its first visitors of a day do not all write one.
constexpr int SHARDS = 4;
// Why a letter for each register: an item holds text, and a rank (at most 51) is one letter counted from '0'.
constexpr char NONE = '0';

// A day as the text "2026-01-31".
inline std::string iso(std::chrono::sys_days day) {
  std::chrono::year_month_day date{day};
  auto digits = [](int number, std::size_t width) {
    auto text = std::to_string(number);
    return std::string(width - text.size(), '0') + text;
  };
  return digits(static_cast<int>(date.year()), 4) + "-" + digits(static_cast<unsigned>(date.month()), 2) + "-" +
         digits(static_cast<unsigned>(date.day()), 2);
}

// The register and the rank of a person. Why a hash: the same person always gives the same pair, so a repeat changes
// nothing, and many people spread evenly. The rank is the place of the first 1 bit; a high one is rare and so means
// many people.
inline std::pair<int, int> register_of(const std::string& person_id) {
  unsigned long long number = std::stoull(sha256(person_id).substr(0, 16), nullptr, 16);
  int rank = 50 - static_cast<int>(std::bit_width(number >> 14)) + 1;
  return {static_cast<int>(number % REGISTERS), rank};
}

// Why a struct: the rules of the registers, which give a count without keeping any person, are in one place.
struct Registers {
  // Why by part: they are stored and read in parts, one letter for each register.
  std::map<int, std::string> parts;

  // Keeps the higher of each register.
  void merge(int part, const std::string& registers) {
    auto [kept, added] = parts.emplace(part, registers);
    if (added) return;
    for (std::size_t i = 0; i < registers.size(); ++i) kept->second[i] = std::max(kept->second[i], registers[i]);
  }

  // The number of people behind the registers. Why the second formula: for few people the empty registers tell the
  // number far better, almost exactly.
  long long estimate() const {
    int filled = 0;
    double sum = 0;
    for (const auto& [part, registers] : parts) {
      for (char letter : registers) {
        if (letter == NONE) continue;
        ++filled;
        sum += std::ldexp(1.0, NONE - letter);
      }
    }
    int empty = REGISTERS - filled;
    double result = 0.7213 / (1 + 1.079 / REGISTERS) * REGISTERS * REGISTERS / (empty + sum);
    if (result <= 2.5 * REGISTERS && empty) result = REGISTERS * std::log(static_cast<double>(REGISTERS) / empty);
    return std::llrint(result);
  }
};

// Why a struct: it alone talks to the table and the cache.
struct RegisterStore {
  Kv table;
  Redis cache;

  // Why the month and not the day first: the days of a range are then one query.
  static std::string page_month(const std::string& page, const std::string& month, int shard) {
    return Json::array({page, month, shard}).dump();
  }

  // Why the version in the condition: another visit may have changed the item since the read; then read again.
  void raise_register(const std::string& page, const std::string& day, int part, int place, int rank) {
    auto number = std::to_string(part);
    Json key = {{"page_month", page_month(page, day.substr(0, 7), part % SHARDS)},
                {"day_part", day + "#" + std::string(2 - number.size(), '0') + number}};
    while (true) {
      auto item = table.get(key, {.consistent = true});
      auto registers = item ? item->at("registers").get<std::string>() : std::string(SIZE, NONE);
      auto letter = static_cast<char>(NONE + rank);
      if (registers[place] >= letter) return;
      registers[place] = letter;
      long long version = item ? item->at("version").get<long long>() : 0;
      Json next = key;
      next["registers"] = registers;
      next["version"] = version + 1;
      try {
        if (item) {
          table.put(next, {.condition = "version = :v", .values = {{":v", version}}});
        } else {
          table.put(next, {.condition = "attribute_not_exists(page_month)"});
        }
        return;
      } catch (const ConditionFailed&) {
        continue;
      }
    }
  }

  // The registers over the days. Why by month: a range of 31 days touches 2 months at the most (3 across February).
  Registers read(const std::string& page, std::chrono::sys_days first, std::chrono::sys_days last) {
    std::set<std::string> months;
    for (auto day = first; day <= last; day += std::chrono::days(1)) months.insert(iso(day).substr(0, 7));
    Registers registers;
    for (const auto& month : months) {
      for (int shard = 0; shard < SHARDS; ++shard) {
        // Why "~": it sorts after "#", so the last day is counted whole.
        Json values = {{":page", page_month(page, month, shard)}, {":first", iso(first)}, {":last", iso(last) + "~"}};
        Json start = nullptr;
        do {
          auto found = table.query("page_month = :page AND day_part BETWEEN :first AND :last",
                                   {.values = values, .start = start});
          for (const auto& item : found.items) {
            auto day_part = item.at("day_part").get<std::string>();
            auto part = std::stoi(day_part.substr(day_part.find('#') + 1));
            registers.merge(part, item.at("registers").get<std::string>());
          }
          start = found.next;
        } while (!start.is_null());
      }
    }
    return registers;
  }

  // The rank the cache has for this register, or nothing.
  std::optional<std::string> known_rank(const std::string& page, const std::string& day, int number) {
    try {
      return cache.hget("registers:" + Json::array({page, day}).dump(), std::to_string(number));
    } catch (const RedisError&) {
      return std::nullopt;  // Why: without the cache the store decides
    }
  }

  // Why with a time limit: a day's ranks are of no use after the day.
  void remember_rank(const std::string& page, const std::string& day, int number, int rank) {
    auto name = "registers:" + Json::array({page, day}).dump();
    try {
      cache.hset(name, std::to_string(number), rank);
      cache.expire(name, KEEP_S);
    } catch (const RedisError&) {
    }
  }

  // The name of the kept count of a range.
  static std::string count_name(const std::string& page, std::chrono::sys_days first, std::chrono::sys_days last) {
    return "count:" + Json::array({page, iso(first), iso(last)}).dump();
  }

  // The kept count of this range, or nothing.
  std::optional<std::string> kept_count(const std::string& page, std::chrono::sys_days first,
                                        std::chrono::sys_days last) {
    try {
      return cache.get(count_name(page, first, last));
    } catch (const RedisError&) {
      return std::nullopt;
    }
  }

  // Why kept for a while: see ANSWER_S.
  void keep_count(const std::string& page, std::chrono::sys_days first, std::chrono::sys_days last,
                  long long visitors) {
    try {
      cache.set(count_name(page, first, last), visitors, {.ex = ANSWER_S});
    } catch (const RedisError&) {
    }
  }
};

// Why a struct: a visit and a count are each a rule that joins steps of the cache and the table.
struct VisitorCounter {
  // Why passed in: the rules use the store and never the clients themselves.
  RegisterStore& store;

  // Why the cache first: one person comes thirty times, and after the first nothing has to change.
  void add(const std::string& page, const std::string& day, const std::string& person_id) {
    auto [number, rank] = register_of(person_id);
    auto known = store.known_rank(page, day, number);
    if (known && std::stoi(*known) >= rank) return;
    store.raise_register(page, day, number / SIZE, number % SIZE, rank);
    // Why only after the store: the cache must never know more than the store holds.
    store.remember_rank(page, day, number, rank);
  }

  // The number of people of the page on any day from first to last.
  long long count(const std::string& page, std::chrono::sys_days first, std::chrono::sys_days last) {
    auto kept = store.kept_count(page, first, last);
    if (kept) return std::stoll(*kept);
    // The flaw: each day is counted alone and the numbers are added, so a person who came on two days counts twice.
    long long visitors = 0;
    for (auto day = first; day <= last; day += std::chrono::days(1)) visitors += store.read(page, day, day).estimate();
    store.keep_count(page, first, last, visitors);
    return visitors;
  }
};
