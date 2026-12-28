// SPDX-License-Identifier: MIT
// The instructions that `hot` runs in one step: up to four operations that often follow each
// other. The first one of such a sequence gets its kind (`join`), and `hot` has an arm for it.
//
// The list was made from counts, not by hand: traces of the interpreted instructions of nginx,
// nginx:alpine, Java, Python, PostgreSQL and Redis, one sequence at a time, each time the one
// that saves the most steps beside the ones that are there already. What a program can add to
// the choice is limited, so that none of them decides alone; Node.js and Apache had no say in
// it. Nothing here is code of a program or a library, only which kinds of instructions follow
// each other. A line is `name: how many, kinds`. More than 60 are not faster (AGENTS.md).
macro_rules! sequences {
    ($m:ident) => {
        $m! {
            S0: 2 Ax Ax,
            S1: 2 Ax Ld64,
            S2: 2 C64 Bc,
            S3: 2 C64 Be,
            S4: 2 C32 Be,
            S5: 2 Ax Br,
            S6: 2 Ax Sp,
            S7: 2 Lp Lp,
            S8: 2 C32 Bc,
            S9: 2 Ld64 Ld64,
            S10: 2 Ax Bl,
            S11: 2 Ax St64,
            S12: 2 Ax Cz,
            S13: 2 Ld64 Cz,
            S14: 2 Ld8 Cz,
            S15: 2 Ld64 Ax,
            S16: 2 Ld32 Cz,
            S17: 2 Ax Ar,
            S18: 4 Ax Ax Ax Ax,
            S19: 2 Ax Ubfm,
            S20: 2 Ax BNear,
            S21: 2 St64 St64,
            S22: 3 Ax Ax Sp,
            S23: 2 Ax Aw,
            S24: 3 Ax Ax Ld64,
            S25: 4 Ax Ld64 Ax Br,
            S26: 3 Ax Ax Bl,
            S27: 3 Ax C64 Be,
            S28: 4 Ax Sp Ax Sp,
            S29: 3 Ax C64 Bc,
            S30: 2 Ar Ar,
            S31: 2 Ubfm Ar,
            S32: 2 Ld64 St64,
            S33: 3 Lp Ax Br,
            S34: 2 Ax Be,
            S35: 2 Aw Aw,
            S36: 3 Ax Ax Br,
            S37: 2 Lp Br,
            S38: 2 Cz Ld64,
            S39: 2 Aw St32,
            S40: 2 Ax Ld32,
            S41: 2 Ax Ld8,
            S42: 2 Ld64 Ar,
            S43: 2 Ld64 Ubfm,
            S44: 3 Sp Ax Sp,
            S45: 4 Ax Ax Ax Bl,
            S46: 3 Ld64 C64 Be,
            S47: 2 Ubfm Ubfm,
            S48: 3 Ax Lp Lp,
            S49: 3 Aw C32 Bc,
            S50: 2 Cz Ubfm,
            S51: 3 Ax Ax Ax,
            S52: 3 Ar C64 Bc,
            S53: 2 Aw Ubfm,
            S54: 2 Ld64 Ld32,
            S55: 2 Sp Sp,
            S56: 3 Ld64 Ax Ld64,
            S57: 2 St64 Ax,
            S58: 2 Cz Cz,
            S59: 3 Ld32 C32 Bc,
        }
    };
}
