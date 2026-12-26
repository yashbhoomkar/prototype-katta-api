// hours.h -- what a place's hours mean and how they are stored. No HTTP here.
// Sample (wrong): touching times are not merged.
#pragma once

#include <algorithm>
#include <chrono>
#include <set>

#include "katta.h"
using namespace katta;

// Why 30 seconds: a change shows within 60, even if the writer could not remove the copy.
constexpr int COPY_S = 30;
// Why 28: four times a day is more than any place has; a body without a limit could be any size.
constexpr std::size_t MAX_TIMES = 28;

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

// True for a whole number from 0 to `most` under this name. Why the type check: the list items are not typed.
inline bool number_ok(const Json& time, const char* key, long long most) {
  if (!time.contains(key) || !time.at(key).is_integer()) return false;
  auto value = time.at(key).get<long long>();
  return value >= 0 && value <= most;
}

// Why a struct: the week and the closed days of a place, and the rules of when it is open.
struct Place {
  std::vector<Json> week;
  // Why a set for the closed days: each is asked for by its date.
  std::set<std::string> closed;

  // Why all before any write: a refused week must leave the old one as it was.
  static bool week_ok(const std::vector<Json>& week) {
    return week.size() <= MAX_TIMES && std::ranges::all_of(week, [](const Json& t) {
      return t.is_object() && number_ok(t, "day", 6) && number_ok(t, "from", 1439) && number_ok(t, "to", 1439) &&
             t.at("from") != t.at("to");
    });
  }

  // open and changes_at from the (start, end) stretches of one date. Why merged first: they can overlap.
  static Json answer(std::vector<std::pair<int, int>> stretches, int minute) {
    std::ranges::sort(stretches);
    std::vector<std::pair<int, int>> merged;
    for (const auto& [start, end] : stretches) {
      // The flaw: two stretches that only touch stay two, so changes_at is the minute where they meet.
      if (!merged.empty() && start < merged.back().second) {
        merged.back().second = std::max(merged.back().second, end);
      } else {
        merged.push_back({start, end});
      }
    }
    for (const auto& [start, end] : merged) {
      if (minute < start) return {{"open", false}, {"changes_at", start}};
      // Why minus 1440: an end after midnight is told as a minute of the next day.
      if (minute < end) return {{"open", true}, {"changes_at", end >= 1440 ? end - 1440 : end}};
    }
    return {{"open", false}};
  }

  // Why two days: a night belongs to the day it starts on, so yesterday's can still be open.
  Json open_at(std::chrono::sys_days on, int minute) const {
    auto before = on - std::chrono::days(1);
    // Monday is 0, Sunday is 6.
    auto weekday = [](std::chrono::sys_days day) {
      return static_cast<int>(std::chrono::weekday(day).iso_encoding()) - 1;
    };
    std::vector<std::pair<int, int>> stretches;
    for (const Json& t : week) {
      int day = t.at("day").get<int>(), from = t.at("from").get<int>(), to = t.at("to").get<int>();
      bool night = to <= from;
      if (night && day == weekday(before) && !closed.contains(iso(before))) stretches.push_back({0, to});
      if (day == weekday(on) && !closed.contains(iso(on))) stretches.push_back({from, night ? to + 1440 : to});
    }
    return answer(stretches, minute);
  }
};

// Why a struct: it alone talks to the table and the cache.
struct PlaceStore {
  Kv table;
  Redis cache;

  // Why one item: a question sees the old week or the new one and never half of each.
  void save_week(const std::string& place_id, const std::vector<Json>& week) {
    Json times = Json::array();
    for (const Json& t : week) times.push_back({{"day", t.at("day")}, {"from", t.at("from")}, {"to", t.at("to")}});
    table.put({{"place_id", place_id}, {"sk", "week"}, {"week", times}});
    forget(place_id);
  }

  // Why an item of its own: nothing has to be read first.
  void close_day(const std::string& place_id, const std::string& day) {
    table.put({{"place_id", place_id}, {"sk", "day#" + day}});
    forget(place_id);
  }

  // Why after a write: the next visitor then sees the change at once.
  void forget(const std::string& place_id) {
    try {
      cache.del(place_id);
    } catch (const RedisError&) {
      // Why nothing: the copy runs out by itself
    }
  }

  // The place, from the cache or the table.
  Place load(const std::string& place_id) {
    std::optional<std::string> kept;
    try {
      kept = cache.get(place_id);
    } catch (const RedisError&) {
      // Why nothing: the table still has the answer
    }
    if (kept) {
      auto place = Json::parse(*kept);
      auto closed = place.at("closed").get<std::vector<std::string>>();
      return {place.at("week").get<std::vector<Json>>(), {closed.begin(), closed.end()}};
    }
    // Why consistent: an old copy must not be put back into the cache.
    auto items = table.query("place_id = :place", {.values = {{":place", place_id}}, .consistent = true}).items;
    Place place;
    for (const Json& item : items) {
      auto sk = item.at("sk").get<std::string>();
      if (sk == "week") place.week = item.at("week").get<std::vector<Json>>();
      if (sk.starts_with("day#")) place.closed.insert(sk.substr(4));
    }
    try {
      std::vector<std::string> closed(place.closed.begin(), place.closed.end());
      Json copy = {{"week", place.week}, {"closed", closed}};
      cache.set(place_id, copy.dump(), {.ex = COPY_S});
    } catch (const RedisError&) {
      // Why nothing: the next visitor reads the table
    }
    return place;
  }
};
