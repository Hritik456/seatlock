-- Takes all the requested seats, or none. Runs as one step, so no other request can get in between.
-- KEYS: holdreq, userseats, then one hold key per seat
-- ARGV: bookingRef, request hash, TTL in ms, max seats per user, then the seat ids in the same order as the keys
-- Returns {'OK'} | {'REPLAY', 'ref|hash'} | {'LIMIT'} | {'CONFLICT', seatId, ...}
local ref = ARGV[1]
local holdreq, userseats = KEYS[1], KEYS[2]

local previous = redis.call('GET', holdreq)
if previous then return {'REPLAY', previous} end

local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
redis.call('ZREMRANGEBYSCORE', userseats, '-inf', now)
if redis.call('ZCARD', userseats) + (#KEYS - 2) > tonumber(ARGV[4]) then return {'LIMIT'} end

local result = {'CONFLICT'}
for i = 3, #KEYS do
  if redis.call('EXISTS', KEYS[i]) == 1 then result[#result + 1] = ARGV[i + 2] end
end
if #result > 1 then return result end

local expiry = string.format('%.0f', now + ARGV[3])
for i = 3, #KEYS do
  redis.call('SET', KEYS[i], ref, 'PXAT', expiry)
  redis.call('ZADD', userseats, expiry, ARGV[i + 2])
end
redis.call('SET', holdreq, ref .. '|' .. ARGV[2], 'PXAT', expiry)

-- The set lives as long as its last member. A sold seat scores +inf and must never expire.
if redis.call('ZCOUNT', userseats, '+inf', '+inf') > 0 then
  redis.call('PERSIST', userseats)
else
  redis.call('PEXPIREAT', userseats, expiry)
end
return {'OK'}
