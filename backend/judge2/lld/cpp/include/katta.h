// katta.h: everything a C++ part file includes. The reader writes `#include "katta.h"` and nothing else of ours.
//
// Why one small header over five: the reader has one name to remember, and each file under katta/ stays about one thing.
// Why our own library and not a web framework: C++ has no standard one, and every line here is compiled with each Run.
#pragma once

#include "katta/json.h"
#include "katta/errors.h"
#include "katta/client.h"
#include "katta/http.h"
#include "katta/sql.h"
#include "katta/redis.h"
#include "katta/kv.h"
#include "katta/queue.h"
#include "katta/docs.h"
#include "katta/cql.h"
#include "katta/blob.h"
#include "katta/search.h"
#include "katta/stream.h"
#include "katta/web.h"
#include "katta/util.h"
