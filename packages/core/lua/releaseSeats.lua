-- Compare-and-delete: removes only what still belongs to this bookingRef.
-- A plain DEL could remove another user's hold, if my request was slow and my key had already expired.
-- KEYS: userseats, one hold key per seat, then optionally holdreq
-- ARGV: bookingRef, then the seat ids in the same order as the keys
-- Returns the number of seat keys deleted.
local ref = ARGV[1]
local seats = #ARGV - 1

local released = 0
for i = 1, seats do
  if redis.call('GET', KEYS[i + 1]) == ref then
    redis.call('DEL', KEYS[i + 1])
    redis.call('ZREM', KEYS[1], ARGV[i + 1])
    released = released + 1
  end
end

local holdreq = KEYS[seats + 2]
if holdreq then
  local value = redis.call('GET', holdreq)
  if value and string.sub(value, 1, #ref + 1) == ref .. '|' then redis.call('DEL', holdreq) end
end
return released
