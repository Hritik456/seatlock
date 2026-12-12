-- Used by rebuild-redis. Puts back the keys of one active MySQL booking.
-- KEYS: userseats, then one hold key per seat
-- ARGV: bookingRef, TTL in ms, then the seat ids in the same order as the keys
-- Returns {keys added, keys fixed}. A key that is already right keeps its TTL.
local ref = ARGV[1]
local time = redis.call('TIME')
local expiry = string.format('%.0f', time[1] * 1000 + math.floor(time[2] / 1000) + ARGV[2])

local added, fixed = 0, 0
for i = 2, #KEYS do
  local current = redis.call('GET', KEYS[i])
  if current ~= ref then
    redis.call('SET', KEYS[i], ref, 'PXAT', expiry)
    if current then fixed = fixed + 1 else added = added + 1 end
  end
  redis.call('ZADD', KEYS[1], 'GT', expiry, ARGV[i + 1])
end

-- The set lives as long as its last member. A sold seat scores +inf and must never expire.
local last = redis.call('ZRANGE', KEYS[1], -1, -1, 'WITHSCORES')[2]
if last == 'inf' then
  redis.call('PERSIST', KEYS[1])
else
  redis.call('PEXPIREAT', KEYS[1], string.format('%.0f', last))
end
return {added, fixed}
