// Two things nearly every design needs and C++ makes long.
#pragma once

#include <cstdint>
#include <string>

namespace katta {

// The world's clock, in milliseconds since 1970. (std::chrono::system_clock reads the same one.)
std::int64_t now_ms();

// A name nobody can guess, of so many random bytes, written with letters, digits, '-' and '_'.
// Why not std::random_device alone: it gives numbers, and an id is text.
std::string random_id(int bytes = 16);

}  // namespace katta
