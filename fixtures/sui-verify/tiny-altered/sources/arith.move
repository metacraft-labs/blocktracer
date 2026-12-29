module tiny::arith;

public fun add(a: u64, b: u64): u64 { a + b }

public fun twice(a: u64): u64 { add(a, a) }
