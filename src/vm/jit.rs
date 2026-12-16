//! Compiles Watch callbacks to WebAssembly, so the browser runs them as machine code instead of the
//! interpreter walking their nodes.
//!
//! A compiled callback counts the same steps the interpreter would and gives the same results: the
//! operations whose results could differ between WebAssembly and Rust, such as `min`, `pow` and the
//! trigonometric functions, call back into the runtime, as do memory accesses. Callbacks that could reach
//! the call depth limit or break out of themselves stay with the interpreter. The one difference is where a
//! callback that runs out of steps inside a loop stops: the interpreter stops at the step that runs out, and
//! compiled code at the end of the loop's iteration. Both report the same error for the frame.

use super::{MAX_DEPTH, Memory, Node, Offset, Op, Program, Scalar, flag};
use crate::runtime::TEMPORARY_BLOCK;
use std::collections::HashMap;

// value and block types
const I32: u8 = 0x7f;
const I64: u8 = 0x7e;
const F32: u8 = 0x7d;
const EMPTY: u8 = 0x40;

// the runtime's functions a compiled callback calls, in import order, with their parameters and results
const IMPORTS: &[(&str, &[u8], &[u8])] = &[
    ("jit_read", &[I32, I32, I64], &[F32]),
    ("jit_write", &[I32, I32, I64, F32], &[]),
    ("jit_access", &[I32, I32, I32, I64, F32], &[F32]),
    (
        "jit_memory",
        &[I32, I32, I32, F32, F32, F32, F32, F32],
        &[F32],
    ),
    ("jit_eager", &[I32, I32, I32, I32], &[F32]),
    ("jit_binary", &[I32, F32, F32], &[F32]),
    ("jit_spawn", &[I32, I32], &[I32]),
];
const READ: u32 = 0;
const WRITE: u32 = 1;
const ACCESS: u32 = 2;
const MEMORY: u32 = 3;
const EAGER: u32 = 4;
const BINARY: u32 = 5;
const SPAWN: u32 = 6;

/// Operations `jit_binary` works out, as Rust does, where WebAssembly could give another result.
pub(super) const BINARY_REM: i32 = 0;
pub(super) const BINARY_POWER: i32 = 1;
pub(super) const BINARY_MIN: i32 = 2;
pub(super) const BINARY_MAX: i32 = 3;

/// `jit_status` after a compiled callback: it ran out of steps, or a runtime call failed.
pub(super) const STATUS_LIMIT: i32 = 1;
pub(super) const STATUS_FAULT: i32 = 2;

// a callback with more nodes than this, counting each use of a shared node, is left to the interpreter
const MAX_NODES: usize = 1_000_000;
// compiled code never comes near the call depth limit, where the interpreter's checks would matter
const DEPTH_MARGIN: usize = 8;
pub(super) const ARGUMENTS: usize = 32;

/// Where the runtime's state keeps what compiled code reads and writes directly.
#[derive(Clone, Copy)]
pub(crate) struct Layout {
    pub arguments: u32,
    pub steps: u32,
    pub status: u32,
    // temporary memory, read and written in place: its values, how many, and the end of those written
    pub temporary: u32,
    pub temporary_length: u32,
    pub temporary_end: u32,
    // where the blocks of `crate::runtime::JIT_BLOCKS` are, as a pointer and a length each
    pub blocks: u32,
    // whether the runtime's memory is shared between threads, which the module's memory import must say
    pub shared: bool,
}

fn uleb(out: &mut Vec<u8>, mut value: u64) {
    loop {
        let byte = (value & 0x7f) as u8;
        value >>= 7;
        if value == 0 {
            out.push(byte);
            return;
        }
        out.push(byte | 0x80);
    }
}

fn sleb(out: &mut Vec<u8>, mut value: i64) {
    loop {
        let byte = (value & 0x7f) as u8;
        value >>= 7;
        let done = (value == 0 && byte & 0x40 == 0) || (value == -1 && byte & 0x40 != 0);
        out.push(if done { byte } else { byte | 0x80 });
        if done {
            return;
        }
    }
}

fn name(out: &mut Vec<u8>, text: &str) {
    uleb(out, text.len() as u64);
    out.extend_from_slice(text.as_bytes());
}

fn section(module: &mut Vec<u8>, id: u8, body: &[u8]) {
    module.push(id);
    uleb(module, body.len() as u64);
    module.extend_from_slice(body);
}

// why a callback is left to the interpreter
#[derive(Debug)]
struct Unsupported;

type Emit = Result<(), Unsupported>;

#[derive(Clone, Copy, PartialEq)]
enum Label {
    // a Watch Block, which a Break with a value leaves
    Block,
    // any other WebAssembly block, loop or if
    Other,
}

/// What every function of a module shares: which nodes compile to their own function.
struct Shared {
    // per node: how many nodes use it, its size and height as a tree, how many Watch Blocks outside it
    // its Breaks leave (where it cannot be a function of its own), and whether it can be compiled at all
    uses: Vec<u32>,
    size: Vec<u32>,
    height: Vec<u32>,
    breaks: Vec<u32>,
    compilable: Vec<bool>,
    // the function of each node compiled on its own, and the nodes still to compile
    functions: HashMap<Part, u32>,
    queue: Vec<Part>,
    next: u32,
}

// a node used in more places than one, of at least this size, is compiled once as its own function
const SHARED_SIZE: u32 = 24;
const LARGE_SIZE: u32 = 1000;
const CROWDED_SIZE: u32 = 48;
// bytes of code after which a function hands its larger parts to functions of their own
const FUNCTION_BUDGET: usize = 64 * 1024;
// globals: the steps taken, and a Break leaving a function: how many Watch Blocks are left to leave, and its value
const STEPS_GLOBAL: u8 = 0;
const BREAK_GLOBAL: u8 = 1;
const VALUE_GLOBAL: u8 = 2;
// the branch a JumpLoop runs next, between the functions that run its groups of branches, or DONE once it ended
const NEXT_GLOBAL: u8 = 3;
const DONE: i32 = -1;
// a JumpLoop of more branches than this runs them in groups of JUMP_GROUP, each a function of its own
const JUMP_GROUPS_FROM: usize = 2 * JUMP_GROUP;
const JUMP_GROUP: usize = 64;
const ESCAPES: u32 = u32::MAX;
// an Execute this large runs its arguments in groups of about this size, each a function of its own
const GROUP_SIZE: u32 = 256;

/// What a function runs: a node; some arguments of an Execute, from `start` to before `end`, whose values it
/// drops; or, with `jump`, some branches of a JumpLoop, for as long as the loop stays among them.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Part {
    node: usize,
    start: usize,
    end: usize,
    jump: bool,
}

const WHOLE: usize = usize::MAX;

impl Shared {
    fn new(program: &Program) -> Self {
        let count = program.nodes.len();
        let mut shared = Self {
            uses: vec![0; count],
            size: vec![0; count],
            height: vec![0; count],
            breaks: vec![0; count],
            compilable: vec![false; count],
            functions: HashMap::new(),
            queue: Vec::new(),
            next: 0,
        };
        // nodes after their children, without recursion
        let mut state = vec![0u8; count];
        let mut stack = Vec::new();
        for root in 0..count {
            if state[root] != 0 {
                continue;
            }
            stack.push(root);
            while let Some(&node) = stack.last() {
                if state[node] == 0 {
                    state[node] = 1;
                    let before = stack.len();
                    program.children(node, |child| {
                        if state[child] == 0 {
                            stack.push(child);
                        }
                    });
                    if stack.len() > before {
                        continue;
                    }
                }
                stack.pop();
                if state[node] == 2 {
                    continue;
                }
                state[node] = 2;
                shared.measure(program, node, &state);
            }
        }
        for node in 0..count {
            program.children(node, |child| {
                shared.uses[child] = shared.uses[child].saturating_add(1)
            });
        }
        shared
    }

    fn measure(&mut self, program: &Program, node: usize, state: &[u8]) {
        let (mut size, mut height, mut breaks, mut compilable) = (1u32, 0u32, 0u32, true);
        program.children(node, |child| {
            // a child still being visited is part of a cycle
            if state[child] != 2 {
                compilable = false;
                return;
            }
            size = size.saturating_add(self.size[child]);
            height = height.max(self.height[child]);
            breaks = breaks.max(self.breaks[child]);
            compilable &= self.compilable[child];
        });
        match &program.nodes[node] {
            Node::Call(Op::Block, _) => breaks = breaks.saturating_sub(1),
            Node::Call(Op::Break, args) => match program.nodes.get(args[0]) {
                Some(Node::Value(count)) if *count >= 1.0 && *count as u32 as f32 == *count => {
                    breaks = breaks.max(*count as u32);
                }
                _ => compilable = false,
            },
            Node::Call(Op::Spawn, args) if args.len() > ARGUMENTS => compilable = false,
            // its input is two levels down
            Node::WriteTemporaryAndReturn(..) => height += 1,
            _ => {}
        }
        if breaks == ESCAPES {
            compilable = false;
        }
        self.size[node] = size;
        self.height[node] = height.saturating_add(1);
        self.breaks[node] = breaks;
        self.compilable[node] = compilable;
    }

    // the function a node is compiled to, where it is called instead of compiled in place
    fn function(&mut self, node: usize, depth: usize, crowded: bool) -> Option<u32> {
        // a shared node is compiled once; a large one runs on its own, and so does any but a small one once its
        // caller has grown large, as optimizing compilers slow down sharply on very large functions
        let size = self.size[node];
        let worth = (self.uses[node] >= 2 && size >= SHARED_SIZE)
            || size >= LARGE_SIZE
            || (crowded && size >= CROWDED_SIZE);
        if !worth || !self.compilable[node] {
            return None;
        }
        if depth + self.height[node] as usize + DEPTH_MARGIN >= MAX_DEPTH {
            return None;
        }
        Some(self.part(Part {
            node,
            start: 0,
            end: WHOLE,
            jump: false,
        }))
    }

    fn part(&mut self, part: Part) -> u32 {
        *self.functions.entry(part).or_insert_with(|| {
            self.queue.push(part);
            self.next += 1;
            self.next - 1
        })
    }
}

struct Function<'a> {
    program: &'a Program,
    shared: &'a mut Shared,
    // the callback the runtime calls, rather than a node another function calls
    root: bool,
    layout: Layout,
    code: Vec<u8>,
    // the types of the locals after the parameters and the step counter
    locals: Vec<u8>,
    // locals of each type, reused once the node that took them is emitted; how many are in use
    f32_pool: Vec<u32>,
    i32_pool: Vec<u32>,
    f32_used: usize,
    i32_used: usize,
    // the offset of a block read in place
    offset_local: Option<u32>,
    labels: Vec<Label>,
    // steps of the code emitted since they were last added to the counter, all of which run together
    pending: u64,
    nodes: usize,
    // whether the callback loops, so its steps have no fixed bound
    loops: bool,
    // the most steps it can take where it does not loop
    bound: u64,
}

// parameters: the state, the program and the steps left; global 0 counts steps across calls
const STATE: u32 = 0;
const PROGRAM: u32 = 1;
const REMAINING: u32 = 2;
const FIRST_LOCAL: u32 = 3;
const MAX_LOCALS: usize = 40_000;

impl Function<'_> {
    fn op(&mut self, byte: u8) {
        self.code.push(byte);
    }

    fn f32_const(&mut self, value: f32) {
        self.code.push(0x43);
        self.code.extend_from_slice(&value.to_le_bytes());
    }

    fn i32_const(&mut self, value: i32) {
        self.code.push(0x41);
        sleb(&mut self.code, i64::from(value));
    }

    fn i64_const(&mut self, value: i64) {
        self.code.push(0x42);
        sleb(&mut self.code, value);
    }

    fn local(&mut self, op: u8, index: u32) {
        self.code.push(op);
        uleb(&mut self.code, u64::from(index));
    }

    fn get(&mut self, index: u32) {
        self.local(0x20, index);
    }

    fn set(&mut self, index: u32) {
        self.local(0x21, index);
    }

    fn tee(&mut self, index: u32) {
        self.local(0x22, index);
    }

    fn call(&mut self, import: u32) {
        self.code.push(0x10);
        uleb(&mut self.code, u64::from(import));
    }

    fn new_local(&mut self, ty: u8) -> Result<u32, Unsupported> {
        if self.locals.len() >= MAX_LOCALS {
            return Err(Unsupported);
        }
        self.locals.push(ty);
        Ok(FIRST_LOCAL + self.locals.len() as u32 - 1)
    }

    // A local the node being emitted can use until it is done. Every value kept in a local is used within
    // the node that took it, so locals are handed out and given back like a stack.
    fn new_f32(&mut self) -> Result<u32, Unsupported> {
        if self.f32_used == self.f32_pool.len() {
            let local = self.new_local(F32)?;
            self.f32_pool.push(local);
        }
        self.f32_used += 1;
        Ok(self.f32_pool[self.f32_used - 1])
    }

    fn new_i32(&mut self) -> Result<u32, Unsupported> {
        if self.i32_used == self.i32_pool.len() {
            let local = self.new_local(I32)?;
            self.i32_pool.push(local);
        }
        self.i32_used += 1;
        Ok(self.i32_pool[self.i32_used - 1])
    }

    fn load(&mut self, op: u8, offset: u32) {
        self.code.push(op);
        uleb(&mut self.code, 2);
        uleb(&mut self.code, u64::from(offset));
    }

    // the value of the block at the offset on the stack, after the block and the state, as `State::read` reads
    // it: in place where the runtime keeps where the block is
    fn read(&mut self, block: i32) -> Emit {
        let Some(slot) = crate::runtime::JIT_BLOCKS
            .iter()
            .position(|&id| id == block)
        else {
            self.call(READ);
            return Ok(());
        };
        let entry = self.layout.blocks + 8 * slot as u32;
        let offset = match self.offset_local {
            Some(local) => local,
            None => {
                let local = self.new_local(I64)?;
                self.offset_local = Some(local);
                local
            }
        };
        let state = self.new_i32()?;
        self.set(offset);
        self.op(0x1a);
        self.set(state);
        self.get(offset);
        self.get(state);
        self.load(0x28, entry + 4);
        self.op(0xad);
        self.op(0x54);
        self.open(0x04, F32, Label::Other);
        self.get(state);
        self.load(0x28, entry);
        self.get(offset);
        self.op(0xa7);
        self.i32_const(2);
        self.op(0x74);
        self.op(0x6a);
        self.load(0x2a, 0);
        self.op(0x05);
        self.f32_const(0.0);
        self.close();
        self.i32_used -= 1;
        Ok(())
    }

    // the value of temporary memory at the offset on the stack, after the state, as `read_temporary` reads it
    fn read_temporary(&mut self) -> Emit {
        let offset = self.new_i32()?;
        let state = self.new_i32()?;
        self.set(offset);
        self.set(state);
        self.get(offset);
        self.i32_const(self.layout.temporary_length as i32);
        self.op(0x49);
        self.open(0x04, F32, Label::Other);
        self.get(state);
        self.get(offset);
        self.i32_const(2);
        self.op(0x74);
        self.op(0x6a);
        self.load(0x2a, self.layout.temporary);
        self.op(0x05);
        self.f32_const(0.0);
        self.close();
        self.i32_used -= 2;
        Ok(())
    }

    // writes the value on the stack to temporary memory at the offset under it, after the state, as
    // `write_temporary` does
    fn write_temporary(&mut self) -> Emit {
        let value = self.new_f32()?;
        let offset = self.new_i32()?;
        let state = self.new_i32()?;
        self.set(value);
        self.set(offset);
        self.set(state);
        self.get(offset);
        self.i32_const(self.layout.temporary_length as i32);
        self.op(0x49);
        self.open(0x04, EMPTY, Label::Other);
        self.get(state);
        self.get(offset);
        self.i32_const(2);
        self.op(0x74);
        self.op(0x6a);
        self.get(value);
        self.store(0x38, self.layout.temporary);
        // the end of those written moves past it
        self.get(state);
        self.get(offset);
        self.i32_const(1);
        self.op(0x6a);
        self.tee(offset);
        self.get(state);
        self.load(0x28, self.layout.temporary_end);
        self.tee(state);
        self.get(offset);
        self.get(state);
        self.op(0x4b);
        self.code.push(0x1b);
        self.store(0x36, self.layout.temporary_end);
        self.close();
        self.i32_used -= 2;
        self.f32_used -= 1;
        Ok(())
    }

    fn store(&mut self, op: u8, offset: u32) {
        self.code.push(op);
        uleb(&mut self.code, 2);
        uleb(&mut self.code, u64::from(offset));
    }

    fn open(&mut self, op: u8, result: u8, label: Label) {
        self.code.push(op);
        self.code.push(result);
        self.labels.push(label);
    }

    fn close(&mut self) {
        self.code.push(0x0b);
        self.labels.pop();
    }

    fn steps(&mut self) {
        self.code.extend_from_slice(&[0x23, STEPS_GLOBAL]);
    }

    fn set_steps(&mut self) {
        self.code.extend_from_slice(&[0x24, STEPS_GLOBAL]);
    }

    // the label of the count-th Watch Block out, if this function has it
    fn block_label(&self, count: usize) -> Option<usize> {
        let mut seen = 0;
        for (i, label) in self.labels.iter().enumerate().rev() {
            if *label == Label::Block {
                seen += 1;
                if seen == count {
                    return Some(self.labels.len() - 1 - i);
                }
            }
        }
        None
    }

    // leaves this function with a Break that still has `count` Watch Blocks to leave, its value on the stack
    fn break_out(&mut self, count: usize) -> Emit {
        if self.root {
            return Err(Unsupported);
        }
        let blocks = self
            .labels
            .iter()
            .filter(|&&label| label == Label::Block)
            .count();
        self.code.extend_from_slice(&[0x24, VALUE_GLOBAL]);
        self.i32_const((count - blocks) as i32);
        self.code.extend_from_slice(&[0x24, BREAK_GLOBAL]);
        self.flush();
        self.f32_const(0.0);
        self.op(0x0f);
        Ok(())
    }

    // adds the steps of the code emitted so far to the counter, before the code can go elsewhere
    fn flush(&mut self) {
        if self.pending == 0 {
            return;
        }
        self.steps();
        self.i32_const(self.pending.min(i32::MAX as u64) as i32);
        self.op(0x6a);
        self.set_steps();
        self.bound = self.bound.saturating_add(self.pending);
        self.pending = 0;
    }

    fn charge(&mut self, steps: u64) {
        self.pending += steps;
    }

    // ends the callback early with `status`, keeping the steps it took
    fn fail(&mut self, status: i32) {
        self.flush();
        self.get(STATE);
        self.steps();
        self.store(0x36, self.layout.steps);
        self.get(STATE);
        self.i32_const(status);
        self.store(0x36, self.layout.status);
        self.f32_const(0.0);
        self.op(0x0f);
    }

    // a value converted as Rust's `as i32` does
    fn truncate_i32(&mut self) {
        self.op(0xfc);
        self.op(0x00);
    }

    fn offset(&mut self, offset: &Offset, depth: usize) -> Emit {
        match offset {
            Offset::Fixed(at) => {
                self.charge(2);
                self.i64_const(i64::from(*at));
            }
            Offset::Node(node) => {
                self.charge(1);
                self.emit(*node, depth + 1)?;
                self.truncate_i32();
                self.op(0xac);
            }
        }
        Ok(())
    }

    // the same offset as an i32, as `read_temporary` takes it
    fn temporary_offset(&mut self, offset: &Offset, depth: usize) -> Emit {
        match offset {
            Offset::Fixed(at) => {
                self.charge(2);
                self.i32_const(*at);
            }
            Offset::Node(node) => {
                self.charge(1);
                self.emit(*node, depth + 1)?;
                self.truncate_i32();
            }
        }
        Ok(())
    }

    fn scalar(&mut self, scalar: Scalar) -> Emit {
        match scalar {
            Scalar::Number(value) => self.f32_const(value),
            Scalar::Temporary(offset) => {
                self.get(STATE);
                self.i32_const(offset);
                self.read_temporary()?;
            }
            Scalar::Memory { block, offset } => {
                self.get(STATE);
                self.i32_const(i32::from(block));
                self.i64_const(i64::from(offset));
                self.read(i32::from(block))?;
            }
        }
        Ok(())
    }

    // the binary operation on the two values on the stack
    fn binary(&mut self, op: Op) -> Emit {
        use Op::*;
        let compare = |f: &mut Self, code: u8| {
            f.op(code);
            f.op(0xb3);
        };
        match op {
            Add => self.op(0x92),
            Subtract => self.op(0x93),
            Multiply => self.op(0x94),
            Divide => self.op(0x95),
            Mod => {
                // a - (a / b).floor() * b, as `modulo` works it out
                let (a, b) = (self.new_f32()?, self.new_f32()?);
                self.set(b);
                self.set(a);
                self.get(a);
                self.get(a);
                self.get(b);
                self.op(0x95);
                self.op(0x8e);
                self.get(b);
                self.op(0x94);
                self.op(0x93);
            }
            Rem | Power | Min | Max => {
                let code = match op {
                    Rem => BINARY_REM,
                    Power => BINARY_POWER,
                    Min => BINARY_MIN,
                    _ => BINARY_MAX,
                };
                let (a, b) = (self.new_f32()?, self.new_f32()?);
                self.set(b);
                self.set(a);
                self.i32_const(code);
                self.get(a);
                self.get(b);
                self.call(BINARY);
            }
            Equal => compare(self, 0x5b),
            NotEqual => compare(self, 0x5c),
            Less => compare(self, 0x5d),
            Greater => compare(self, 0x5e),
            LessOr => compare(self, 0x5f),
            GreaterOr => compare(self, 0x60),
            _ => return Err(Unsupported),
        }
        Ok(())
    }

    // `count` values on the stack, into the state's argument slots in order
    fn arguments(&mut self, count: usize) -> Emit {
        let mut locals = Vec::with_capacity(count);
        for _ in 0..count {
            locals.push(self.new_f32()?);
        }
        for &local in locals.iter().rev() {
            self.set(local);
        }
        for (i, &local) in locals.iter().enumerate() {
            self.get(STATE);
            self.get(local);
            self.store(0x38, self.layout.arguments + 4 * i as u32);
        }
        Ok(())
    }

    fn emit(&mut self, node: usize, depth: usize) -> Emit {
        let crowded = self.code.len() > FUNCTION_BUDGET;
        if let Some(function) = self.shared.function(node, depth, crowded) {
            // a shared node runs in its own function, which counts its own steps
            let escapes = self.shared.breaks[node] as usize;
            return self.call_function(function, escapes);
        }
        let taken = (self.f32_used, self.i32_used);
        let result = self.emit_node(node, depth);
        (self.f32_used, self.i32_used) = taken;
        result
    }

    // calls a function of the module, which leaves its value, and goes on with a Break that left it
    fn call_function(&mut self, function: u32, escapes: usize) -> Emit {
        {
            self.flush();
            self.loops = true;
            self.get(STATE);
            self.get(PROGRAM);
            self.get(REMAINING);
            self.code.push(0x10);
            uleb(&mut self.code, u64::from(IMPORTS.len() as u32 + function));
            // where it failed, so does this function
            self.get(STATE);
            self.code.push(0x28);
            uleb(&mut self.code, 2);
            uleb(&mut self.code, u64::from(self.layout.status));
            self.open(0x04, EMPTY, Label::Other);
            self.f32_const(0.0);
            self.op(0x0f);
            self.close();
            // a Break the function left with goes on to its Watch Block here, or further out
            if escapes > 0 {
                let left = self.new_i32()?;
                self.code.extend_from_slice(&[0x23, BREAK_GLOBAL]);
                self.tee(left);
                self.open(0x04, EMPTY, Label::Other);
                self.i32_const(0);
                self.code.extend_from_slice(&[0x24, BREAK_GLOBAL]);
                for count in 1..=escapes {
                    self.get(left);
                    self.i32_const(count as i32);
                    self.op(0x46);
                    self.open(0x04, EMPTY, Label::Other);
                    self.code.extend_from_slice(&[0x23, VALUE_GLOBAL]);
                    match self.block_label(count) {
                        Some(target) => {
                            self.code.push(0x0c);
                            uleb(&mut self.code, target as u64);
                        }
                        None => self.break_out(count)?,
                    }
                    self.close();
                }
                self.close();
            }
            Ok(())
        }
    }

    // the arguments of an Execute from `start` to before `end`, their values dropped
    fn emit_group(&mut self, args: &[usize], depth: usize) -> Emit {
        for &arg in args {
            self.emit(arg, depth)?;
            self.op(0x1a);
        }
        Ok(())
    }

    fn emit_node(&mut self, node: usize, depth: usize) -> Emit {
        self.nodes += 1;
        if self.nodes > MAX_NODES {
            return Err(Unsupported);
        }
        if depth + DEPTH_MARGIN >= MAX_DEPTH {
            return Err(Unsupported);
        }
        let program = self.program;
        // every node takes a step as it is reached
        self.charge(1);
        match program.nodes.get(node).ok_or(Unsupported)? {
            Node::Value(value) => self.f32_const(*value),
            Node::Call(op, args) => self.call_node(node, *op, args, depth)?,
            Node::Select(test, yes, no) => {
                self.f32_const(*yes);
                self.f32_const(*no);
                self.emit(*test, depth + 1)?;
                self.charge(1);
                self.f32_const(0.0);
                self.op(0x5c);
                self.op(0x1b);
            }
            Node::Sequence(body, value) => {
                for &instruction in body.iter() {
                    self.emit(instruction, depth + 1)?;
                    self.op(0x1a);
                }
                self.charge(1);
                self.f32_const(*value);
            }
            Node::ScalarBinary(op, left, right) => {
                self.charge((left.steps() + right.steps()) as u64);
                self.scalar(*left)?;
                self.scalar(*right)?;
                self.binary(*op)?;
            }
            Node::Read(block, at) => {
                self.get(STATE);
                self.i32_const(*block);
                self.offset(at, depth)?;
                self.read(*block)?;
            }
            Node::Write(block, at, value) => {
                let result = self.new_f32()?;
                self.get(STATE);
                self.i32_const(*block);
                self.offset(at, depth)?;
                self.emit(*value, depth + 1)?;
                self.tee(result);
                self.call(WRITE);
                self.get(result);
            }
            Node::ReadTemporary(at) => {
                self.get(STATE);
                self.temporary_offset(at, depth)?;
                self.read_temporary()?;
            }
            Node::WriteTemporary(at, value) => {
                let result = self.new_f32()?;
                self.get(STATE);
                self.temporary_offset(at, depth)?;
                self.emit(*value, depth + 1)?;
                self.tee(result);
                self.write_temporary()?;
                self.get(result);
            }
            Node::WriteTemporaryAndReturn(at, input, result) => {
                self.charge(3);
                self.get(STATE);
                self.i32_const(*at);
                self.emit(*input, depth + 2)?;
                self.write_temporary()?;
                self.charge(1);
                self.f32_const(*result);
            }
            Node::WriteValue(block, at, value) => {
                self.charge(3);
                self.get(STATE);
                if *block == TEMPORARY_BLOCK {
                    self.i32_const(*at);
                    self.f32_const(*value);
                    self.write_temporary()?;
                } else {
                    self.i32_const(*block);
                    self.i64_const(i64::from(*at));
                    self.f32_const(*value);
                    self.call(WRITE);
                }
                self.f32_const(*value);
            }
            Node::DirectMemory(mode, block, at, value) => {
                self.charge(2);
                let mode = memory_code(*mode);
                self.get(STATE);
                self.i32_const(mode);
                self.i32_const(*block);
                self.i64_const(i64::from(*at));
                match value {
                    Some(value) => self.emit(*value, depth + 1)?,
                    None => self.f32_const(0.0),
                }
                self.call(ACCESS);
            }
            Node::ShiftedMemory(index) => {
                let memory = &program.shifted_memory[*index];
                self.charge(2);
                self.get(STATE);
                if !matches!(memory.mode, Memory::Get) {
                    self.i32_const(memory_code(memory.mode));
                }
                self.i32_const(memory.block);
                // base + (index as i32) * stride, in 64 bits as the interpreter works it out
                self.i64_const(i64::from(memory.base));
                self.emit(memory.index, depth + 1)?;
                self.charge(1);
                self.truncate_i32();
                self.op(0xac);
                self.i64_const(i64::from(memory.stride));
                self.op(0x7e);
                self.op(0x7c);
                if matches!(memory.mode, Memory::Get) {
                    self.read(memory.block)?;
                } else {
                    match memory.value {
                        Some(value) => self.emit(value, depth + 1)?,
                        None => self.f32_const(0.0),
                    }
                    self.call(ACCESS);
                }
            }
        }
        Ok(())
    }

    fn call_node(&mut self, node: usize, op: Op, args: &[usize], depth: usize) -> Emit {
        use Op::*;
        let depth = depth + 1;
        match op {
            If => {
                self.emit(args[0], depth)?;
                self.f32_const(0.0);
                self.op(0x5c);
                self.flush();
                self.open(0x04, F32, Label::Other);
                self.emit(args[1], depth)?;
                self.flush();
                self.op(0x05);
                self.emit(args[2], depth)?;
                self.flush();
                self.close();
            }
            And | Or => {
                let find = matches!(op, Or);
                let Some((&last, rest)) = args.split_last() else {
                    self.f32_const(flag(!find));
                    return Ok(());
                };
                // the first value that decides the result leaves the block with it; the code stays flat, as
                // optimizing compilers slow down sharply on deeply nested branches
                let value = self.new_f32()?;
                self.flush();
                self.open(0x02, F32, Label::Other);
                for &arg in rest {
                    self.emit(arg, depth)?;
                    self.tee(value);
                    self.f32_const(0.0);
                    self.op(if find { 0x5c } else { 0x5b });
                    self.flush();
                    self.open(0x04, EMPTY, Label::Other);
                    self.get(value);
                    self.code.push(0x0c);
                    uleb(&mut self.code, 1);
                    self.close();
                }
                self.emit(last, depth)?;
                self.flush();
                self.close();
            }
            Execute | Execute0 if self.shared.size[node] >= LARGE_SIZE && args.len() > 1 => {
                // a long run of small arguments would make a function too large to optimize: groups of them
                // run as functions of their own
                let last = if matches!(op, Execute0) {
                    args.len()
                } else {
                    args.len() - 1
                };
                let mut start = 0;
                while start < last {
                    let (mut end, mut size, mut height, mut escapes) = (start, 0u32, 0u32, 0u32);
                    while end < last
                        && (end == start || size + self.shared.size[args[end]] <= GROUP_SIZE)
                    {
                        size += self.shared.size[args[end]];
                        height = height.max(self.shared.height[args[end]]);
                        escapes = escapes.max(self.shared.breaks[args[end]]);
                        end += 1;
                    }
                    let fits = depth + height as usize + 1 + DEPTH_MARGIN < MAX_DEPTH;
                    if end - start > 1 && fits {
                        let function = self.shared.part(Part {
                            node,
                            start,
                            end,
                            jump: false,
                        });
                        self.call_function(function, escapes as usize)?;
                        self.op(0x1a);
                    } else {
                        self.emit_group(&args[start..end], depth)?;
                    }
                    start = end;
                }
                if matches!(op, Execute0) {
                    self.f32_const(0.0);
                } else {
                    self.emit(args[last], depth)?;
                }
            }
            Execute | Execute0 => {
                for (i, &arg) in args.iter().enumerate() {
                    self.emit(arg, depth)?;
                    if i + 1 < args.len() || matches!(op, Execute0) {
                        self.op(0x1a);
                    }
                }
                if args.is_empty() || matches!(op, Execute0) {
                    self.f32_const(0.0);
                }
            }
            Block => {
                self.flush();
                self.open(0x02, F32, Label::Block);
                self.emit(args[0], depth)?;
                self.flush();
                self.close();
            }
            Break => {
                let Some(Node::Value(count)) = self.program.nodes.get(args[0]) else {
                    return Err(Unsupported);
                };
                let count = *count as usize;
                self.emit(args[0], depth)?;
                self.op(0x1a);
                self.emit(args[1], depth)?;
                // the label of the count-th Watch Block out, or a caller's further out
                match self.block_label(count) {
                    Some(target) => {
                        self.flush();
                        self.code.push(0x0c);
                        uleb(&mut self.code, target as u64);
                    }
                    None => self.break_out(count)?,
                }
            }
            While | DoWhile => {
                self.loops = true;
                let (test, body) = if matches!(op, DoWhile) {
                    self.emit(args[0], depth)?;
                    self.op(0x1a);
                    (args[1], args[0])
                } else {
                    (args[0], args[1])
                };
                self.flush();
                self.open(0x02, EMPTY, Label::Other);
                self.open(0x03, EMPTY, Label::Other);
                self.emit(test, depth)?;
                self.f32_const(0.0);
                self.op(0x5b);
                self.flush();
                self.code.push(0x0d);
                uleb(&mut self.code, 1);
                self.emit(body, depth)?;
                self.op(0x1a);
                self.back_edge();
                self.code.push(0x0c);
                uleb(&mut self.code, 0);
                self.close();
                self.close();
                self.f32_const(0.0);
            }
            JumpLoop if args.len() >= JUMP_GROUPS_FROM => self.jump_groups(node, args, depth)?,
            JumpLoop => self.jump_loop(args, depth)?,
            Switch | SwitchWithDefault | SwitchInteger | SwitchIntegerWithDefault => {
                self.switch(op, args, depth)?
            }
            Add | Subtract | Multiply | Divide | Mod | Rem | Power => {
                let Some((&first, rest)) = args.split_first() else {
                    self.f32_const(flag(matches!(op, Multiply | Divide | Power)));
                    return Ok(());
                };
                self.emit(first, depth)?;
                for &arg in rest {
                    self.emit(arg, depth)?;
                    self.binary(op)?;
                }
            }
            Spawn => {
                if args.len() > ARGUMENTS {
                    return Err(Unsupported);
                }
                for &arg in args {
                    self.emit(arg, depth)?;
                }
                self.arguments(args.len())?;
                self.get(STATE);
                self.i32_const(args.len() as i32);
                self.call(SPAWN);
                self.op(0x45);
                self.open(0x04, EMPTY, Label::Other);
                self.op(0x05);
                self.fail(STATUS_FAULT);
                self.close();
                self.f32_const(0.0);
            }
            Memory(mode, address) => {
                let count = args.len().min(5);
                self.get(STATE);
                self.get(PROGRAM);
                self.i32_const(self.program.jit_op(Op::Memory(mode, address)));
                for &arg in &args[..count] {
                    self.emit(arg, depth)?;
                }
                for _ in count..5 {
                    self.f32_const(0.0);
                }
                self.call(MEMORY);
            }
            _ => self.eager(op, args, depth)?,
        }
        Ok(())
    }

    fn eager(&mut self, op: Op, args: &[usize], depth: usize) -> Emit {
        use Op::*;
        let count = args.len().min(19);
        for &arg in &args[..count] {
            self.emit(arg, depth)?;
        }
        // the operations whose results WebAssembly works out exactly as Rust does
        match (op, count) {
            (Abs, 1) => self.op(0x8b),
            (Negate, 1) => self.op(0x8c),
            (Ceil, 1) => self.op(0x8d),
            (Floor, 1) => self.op(0x8e),
            (Trunc, 1) => self.op(0x8f),
            (Round, 1) => self.op(0x90),
            (Not, 1) => {
                self.f32_const(0.0);
                self.op(0x5b);
                self.op(0xb3);
            }
            (Frac, 1) => {
                let x = self.new_f32()?;
                self.tee(x);
                self.get(x);
                self.op(0x8e);
                self.op(0x93);
            }
            (Sign, 1) => {
                let x = self.new_f32()?;
                self.tee(x);
                self.f32_const(0.0);
                self.op(0x5e);
                self.op(0xb3);
                self.get(x);
                self.f32_const(0.0);
                self.op(0x5d);
                self.op(0xb3);
                self.op(0x93);
            }
            (Equal | NotEqual | Greater | GreaterOr | Less | LessOr | Min | Max, 2) => {
                self.binary(op)?
            }
            _ => {
                self.arguments(count)?;
                self.get(STATE);
                self.get(PROGRAM);
                self.i32_const(self.program.jit_op(op));
                self.i32_const(count as i32);
                self.call(EAGER);
            }
        }
        Ok(())
    }

    // at the end of a loop's iteration, stop where the steps have run out
    fn back_edge(&mut self) {
        self.flush();
        self.steps();
        self.get(REMAINING);
        self.op(0x4a);
        self.open(0x04, EMPTY, Label::Other);
        self.fail(STATUS_LIMIT);
        self.close();
    }

    fn jump_loop(&mut self, args: &[usize], depth: usize) -> Emit {
        self.loops = true;
        let count = args.len();
        if count == 0 {
            self.f32_const(0.0);
            return Ok(());
        }
        let next = self.new_i32()?;
        let value = self.new_f32()?;
        self.i32_const(0);
        self.set(next);
        self.flush();
        // block $done (result f32) / loop $top / count + 1 blocks, the innermost dispatching on `next`
        self.open(0x02, F32, Label::Other);
        self.open(0x03, EMPTY, Label::Other);
        for _ in 0..=count {
            self.open(0x02, EMPTY, Label::Other);
        }
        self.get(next);
        self.code.push(0x0e);
        uleb(&mut self.code, count as u64);
        for i in 0..count {
            uleb(&mut self.code, i as u64);
        }
        // past the last branch, the loop's value is 0
        uleb(&mut self.code, count as u64);
        for (i, &branch) in args.iter().enumerate() {
            // the end of the i-th block leads here; the done label is count - i + 1 out
            self.close();
            self.emit(branch, depth)?;
            self.flush();
            let done = (count - i + 1) as u64;
            if i + 1 == count {
                self.code.push(0x0c);
                uleb(&mut self.code, done);
                continue;
            }
            // value as usize, then back to f32: anything else ends the loop with 0
            self.tee(value);
            self.op(0xfc);
            self.op(0x01);
            self.set(next);
            self.get(value);
            self.get(next);
            self.op(0xb3);
            self.op(0x5c);
            self.open(0x04, EMPTY, Label::Other);
            self.f32_const(0.0);
            self.code.push(0x0c);
            uleb(&mut self.code, done + 1);
            self.close();
            self.back_edge();
            self.code.push(0x0c);
            uleb(&mut self.code, (count - i) as u64);
        }
        // the block past every branch
        self.close();
        self.f32_const(0.0);
        self.code.push(0x0c);
        uleb(&mut self.code, 1);
        self.close();
        self.op(0x00);
        self.close();
        Ok(())
    }

    // a JumpLoop of many branches, as a loop calling the function of the group of the next branch until one
    // ends it: a single function of them all would be too large to optimize
    fn jump_groups(&mut self, node: usize, args: &[usize], depth: usize) -> Emit {
        self.loops = true;
        let count = args.len();
        let groups = count.div_ceil(JUMP_GROUP);
        let mut functions = Vec::with_capacity(groups);
        for start in (0..count).step_by(JUMP_GROUP) {
            let end = (start + JUMP_GROUP).min(count);
            let branches = &args[start..end];
            let height = branches
                .iter()
                .map(|&branch| self.shared.height[branch])
                .max()
                .unwrap_or(0);
            if depth + height as usize + 1 + DEPTH_MARGIN >= MAX_DEPTH {
                return Err(Unsupported);
            }
            let escapes = branches
                .iter()
                .map(|&branch| self.shared.breaks[branch])
                .max()
                .unwrap_or(0);
            functions.push((
                self.shared.part(Part {
                    node,
                    start,
                    end,
                    jump: true,
                }),
                escapes as usize,
            ));
        }
        let value = self.new_f32()?;
        self.i32_const(0);
        self.code.extend_from_slice(&[0x24, NEXT_GLOBAL]);
        self.flush();
        // block $done (result f32) / loop $top / groups + 1 blocks, the innermost dispatching on the group
        self.open(0x02, F32, Label::Other);
        self.open(0x03, EMPTY, Label::Other);
        for _ in 0..=groups {
            self.open(0x02, EMPTY, Label::Other);
        }
        self.code.extend_from_slice(&[0x23, NEXT_GLOBAL]);
        self.i32_const(JUMP_GROUP as i32);
        self.op(0x6e);
        self.code.push(0x0e);
        uleb(&mut self.code, groups as u64);
        for i in 0..groups {
            uleb(&mut self.code, i as u64);
        }
        uleb(&mut self.code, groups as u64);
        for (i, &(function, escapes)) in functions.iter().enumerate() {
            self.close();
            self.call_function(function, escapes)?;
            self.set(value);
            // the group ended the loop with its value, or names the next branch
            self.code.extend_from_slice(&[0x23, NEXT_GLOBAL]);
            self.i32_const(DONE);
            self.op(0x46);
            self.open(0x04, EMPTY, Label::Other);
            self.get(value);
            self.code.push(0x0c);
            uleb(&mut self.code, (groups - i + 2) as u64);
            self.close();
            self.code.push(0x0c);
            uleb(&mut self.code, (groups - i) as u64);
        }
        // groups name only branches there are, but past them the loop's value is 0
        self.close();
        self.f32_const(0.0);
        self.code.push(0x0c);
        uleb(&mut self.code, 1);
        self.close();
        self.op(0x00);
        self.close();
        Ok(())
    }

    // the branches of a JumpLoop from `start` to before `end`, from the one NEXT_GLOBAL names until the loop
    // leaves them: NEXT_GLOBAL then names the branch it goes on to, or is DONE with the loop's value returned
    fn jump_group(&mut self, args: &[usize], start: usize, end: usize, depth: usize) -> Emit {
        self.loops = true;
        let count = args.len();
        let width = end - start;
        let next = self.new_i32()?;
        let value = self.new_f32()?;
        self.code.extend_from_slice(&[0x23, NEXT_GLOBAL]);
        self.set(next);
        self.flush();
        self.open(0x02, F32, Label::Other);
        self.open(0x03, EMPTY, Label::Other);
        for _ in 0..=width {
            self.open(0x02, EMPTY, Label::Other);
        }
        self.get(next);
        self.i32_const(start as i32);
        self.op(0x6b);
        self.code.push(0x0e);
        uleb(&mut self.code, width as u64);
        for i in 0..width {
            uleb(&mut self.code, i as u64);
        }
        uleb(&mut self.code, width as u64);
        for i in 0..width {
            self.close();
            let index = start + i;
            self.emit(args[index], depth)?;
            self.flush();
            let done = (width - i + 1) as u64;
            if index + 1 == count {
                self.i32_const(DONE);
                self.code.extend_from_slice(&[0x24, NEXT_GLOBAL]);
                self.code.push(0x0c);
                uleb(&mut self.code, done);
                continue;
            }
            // value as usize, then back to f32: anything else ends the loop with 0
            self.tee(value);
            self.op(0xfc);
            self.op(0x01);
            self.set(next);
            self.get(value);
            self.get(next);
            self.op(0xb3);
            self.op(0x5c);
            self.open(0x04, EMPTY, Label::Other);
            self.i32_const(DONE);
            self.code.extend_from_slice(&[0x24, NEXT_GLOBAL]);
            self.f32_const(0.0);
            self.code.push(0x0c);
            uleb(&mut self.code, done + 1);
            self.close();
            self.back_edge();
            // on among these branches, or to another group's
            self.get(next);
            self.i32_const(start as i32);
            self.op(0x6b);
            self.i32_const(width as i32);
            self.op(0x49);
            self.code.push(0x0d);
            uleb(&mut self.code, (width - i) as u64);
            self.code.push(0x0c);
            uleb(&mut self.code, (width - i - 1) as u64);
        }
        // past these branches: to another group's, or past every branch, where the loop's value is 0
        self.close();
        self.i32_const(DONE);
        self.get(next);
        self.get(next);
        self.i32_const(count as i32);
        self.op(0x4f);
        self.code.push(0x1b);
        self.code.extend_from_slice(&[0x24, NEXT_GLOBAL]);
        self.f32_const(0.0);
        self.code.push(0x0c);
        uleb(&mut self.code, 1);
        self.close();
        self.op(0x00);
        self.close();
        Ok(())
    }

    fn switch(&mut self, op: Op, args: &[usize], depth: usize) -> Emit {
        use Op::*;
        let key = self.new_f32()?;
        self.emit(args[0], depth)?;
        self.set(key);
        let branches = &args[1..];
        let with_default = matches!(op, SwitchWithDefault | SwitchIntegerWithDefault);
        let (branches, default) = if with_default {
            let (&default, rest) = branches.split_last().ok_or(Unsupported)?;
            (rest, Some(default))
        } else {
            (branches, None)
        };
        let fallback = |f: &mut Self| -> Emit {
            match default {
                Some(default) => f.emit(default, depth),
                None => {
                    f.f32_const(0.0);
                    Ok(())
                }
            }
        };
        if matches!(op, SwitchInteger | SwitchIntegerWithDefault) {
            // the branch at `key as usize`, where that index is the key itself, through one jump table
            let index = self.new_i32()?;
            let count = branches.len();
            self.get(key);
            self.op(0xfc);
            self.op(0x01);
            self.set(index);
            self.flush();
            self.open(0x02, F32, Label::Other);
            self.open(0x02, EMPTY, Label::Other);
            for _ in 0..count {
                self.open(0x02, EMPTY, Label::Other);
            }
            self.get(index);
            self.op(0xb3);
            self.get(key);
            self.op(0x5c);
            self.code.push(0x0d);
            uleb(&mut self.code, count as u64);
            self.get(index);
            self.code.push(0x0e);
            uleb(&mut self.code, count as u64);
            for i in 0..count {
                uleb(&mut self.code, i as u64);
            }
            uleb(&mut self.code, count as u64);
            for (i, &branch) in branches.iter().enumerate() {
                self.close();
                self.emit(branch, depth)?;
                self.flush();
                self.code.push(0x0c);
                uleb(&mut self.code, (count - i) as u64);
            }
            self.close();
            fallback(self)?;
            self.flush();
            self.close();
            return Ok(());
        }
        // each case in turn, the code flat inside one block
        self.flush();
        self.open(0x02, F32, Label::Other);
        for pair in branches.as_chunks::<2>().0 {
            self.emit(pair[0], depth)?;
            self.get(key);
            self.op(0x5b);
            self.flush();
            self.open(0x04, EMPTY, Label::Other);
            self.emit(pair[1], depth)?;
            self.flush();
            self.code.push(0x0c);
            uleb(&mut self.code, 1);
            self.close();
        }
        fallback(self)?;
        self.flush();
        self.close();
        Ok(())
    }

    fn finish(mut self) -> Vec<u8> {
        self.flush();
        // the steps taken go to the state; the value is the callback's result
        if self.root {
            // the runtime reads the steps a callback took from the state
            self.locals.push(F32);
            let result = FIRST_LOCAL + self.locals.len() as u32 - 1;
            self.set(result);
            self.get(STATE);
            self.steps();
            self.store(0x36, self.layout.steps);
            self.get(result);
        }
        self.op(0x0b);
        let mut prologue = Vec::new();
        if self.root {
            // a callback starts counting from 0, with no Break under way
            prologue.extend_from_slice(&[
                0x41,
                0x00,
                0x24,
                STEPS_GLOBAL,
                0x41,
                0x00,
                0x24,
                BREAK_GLOBAL,
            ]);
        }
        // the locals in runs of one type
        let mut runs: Vec<(u32, u8)> = Vec::new();
        for &ty in &self.locals {
            match runs.last_mut() {
                Some((count, last)) if *last == ty => *count += 1,
                _ => runs.push((1, ty)),
            }
        }
        let mut body = Vec::new();
        uleb(&mut body, runs.len() as u64);
        for (count, ty) in runs {
            uleb(&mut body, u64::from(count));
            body.push(ty);
        }
        body.extend_from_slice(&prologue);
        body.extend_from_slice(&self.code);
        body
    }
}

fn memory_code(mode: Memory) -> i32 {
    match mode {
        Memory::Get => 0,
        Memory::Set => 1,
        Memory::Add => 2,
        Memory::Subtract => 3,
        Memory::Multiply => 4,
        Memory::Divide => 5,
        Memory::Mod => 6,
        Memory::Rem => 7,
        Memory::Power => 8,
        Memory::Increment(true) => 9,
        Memory::Increment(false) => 10,
        Memory::Decrement(true) => 11,
        Memory::Decrement(false) => 12,
    }
}

#[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
pub(super) fn memory_mode(code: i32) -> Memory {
    match code {
        1 => Memory::Set,
        2 => Memory::Add,
        3 => Memory::Subtract,
        4 => Memory::Multiply,
        5 => Memory::Divide,
        6 => Memory::Mod,
        7 => Memory::Rem,
        8 => Memory::Power,
        9 => Memory::Increment(true),
        10 => Memory::Increment(false),
        11 => Memory::Decrement(true),
        12 => Memory::Decrement(false),
        _ => Memory::Get,
    }
}

/// A compiled callback, and the most steps it can take, or None where it loops.
pub(super) struct Compiled {
    pub root: usize,
    pub bound: Option<u64>,
}

impl Program {
    fn compile_function(
        &self,
        shared: &mut Shared,
        part: Part,
        root: bool,
        layout: Layout,
    ) -> Result<(Vec<u8>, Option<u64>), Unsupported> {
        let mut function = Function {
            program: self,
            shared,
            root,
            layout,
            code: Vec::new(),
            locals: Vec::new(),
            f32_pool: Vec::new(),
            i32_pool: Vec::new(),
            f32_used: 0,
            i32_used: 0,
            offset_local: None,
            labels: Vec::new(),
            pending: 0,
            nodes: 0,
            loops: false,
            bound: 0,
        };
        // a node of its own runs as its node would, from its first step
        let node = part.node;
        let result = if root {
            function.emit(node, 0)
        } else if part.end == WHOLE {
            function.emit_node(node, 0)
        } else {
            let Some(Node::Call(_, args)) = self.nodes.get(node) else {
                return Err(Unsupported);
            };
            if part.jump {
                function.jump_group(args, part.start, part.end, 0)
            } else {
                function
                    .emit_group(&args[part.start..part.end], 0)
                    .map(|()| function.f32_const(0.0))
            }
        };
        result?;
        function.flush();
        let bound = (!function.loops).then_some(function.bound);
        Ok((function.finish(), bound))
    }

    /// Compiles the callbacks it can into a WebAssembly module that exports them as `f0`, `f1` and so on,
    /// with the nodes they share compiled once as functions of their own.
    pub(super) fn compile_module(
        &self,
        roots: &[usize],
        layout: Layout,
    ) -> (Vec<u8>, Vec<Compiled>) {
        let mut shared = Shared::new(self);
        let mut bodies = Vec::new();
        let mut compiled = Vec::new();
        for &root in roots {
            if !shared.compilable[root] {
                continue;
            }
            // a callback that fails leaves the functions it asked for, which others may share
            let mark = (shared.next, shared.queue.len(), shared.functions.clone());
            match self.compile_function(
                &mut shared,
                Part {
                    node: root,
                    start: 0,
                    end: WHOLE,
                    jump: false,
                },
                true,
                layout,
            ) {
                Ok((body, bound)) => {
                    bodies.push(body);
                    compiled.push(Compiled { root, bound });
                }
                Err(Unsupported) => {
                    (shared.next, _, shared.functions) = mark.clone();
                    shared.queue.truncate(mark.1);
                }
            }
        }
        // the shared nodes the callbacks call, in the order they were asked for
        let mut internal = Vec::new();
        let mut done = 0;
        while done < shared.queue.len() {
            let part = shared.queue[done];
            done += 1;
            match self.compile_function(&mut shared, part, false, layout) {
                Ok((body, _)) => internal.push(body),
                // calls to a function missing from the module would not run: compile nothing
                Err(Unsupported) => return (Vec::new(), Vec::new()),
            }
        }
        if compiled.is_empty() {
            return (Vec::new(), Vec::new());
        }
        (module_of(&internal, &bodies, layout.shared), compiled)
    }
}

// array.new_fixed accepts at most 10,000 elements. Larger engines keep individual exports.
pub(super) fn dispatch(count: usize) -> bool {
    cfg!(target_feature = "tail-call") && count <= 10_000
}

// the shared functions come first, numbered as the calls to them are, then the callbacks
fn module_of(internal: &[Vec<u8>], roots: &[Vec<u8>], shared: bool) -> Vec<u8> {
    let dispatch = dispatch(roots.len());
    let functions = roots.len() + internal.len();
    let callback = IMPORTS.len() as u8;
    let array = callback + 1;
    let first = IMPORTS.len() + internal.len();
    let mut module = vec![0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
    // types: one per import, then every function's (state, program, remaining) -> f32
    let mut types = Vec::new();
    uleb(
        &mut types,
        IMPORTS.len() as u64 + if dispatch { 3 } else { 1 },
    );
    for (_, params, results) in IMPORTS {
        types.push(0x60);
        uleb(&mut types, params.len() as u64);
        types.extend_from_slice(params);
        uleb(&mut types, results.len() as u64);
        types.extend_from_slice(results);
    }
    types.extend_from_slice(&[0x60, 3, I32, I32, I32, 1, F32]);
    if dispatch {
        // immutable array of typed callback references and (state, program, remaining, index) -> f32
        types.extend_from_slice(&[0x5e, 0x64, callback, 0, 0x60, 4, I32, I32, I32, I32, 1, F32]);
    }
    section(&mut module, 1, &types);
    let mut imports = Vec::new();
    uleb(&mut imports, IMPORTS.len() as u64 + 1);
    name(&mut imports, "env");
    name(&mut imports, "memory");
    if shared {
        // shared, from no pages up to as many as there can be
        imports.extend_from_slice(&[0x02, 0x03, 0x00, 0x80, 0x80, 0x04]);
    } else {
        imports.extend_from_slice(&[0x02, 0x00, 0x00]);
    }
    for (i, (field, _, _)) in IMPORTS.iter().enumerate() {
        name(&mut imports, "env");
        name(&mut imports, field);
        imports.push(0x00);
        uleb(&mut imports, i as u64);
    }
    section(&mut module, 2, &imports);
    let mut declarations = Vec::new();
    uleb(&mut declarations, functions as u64 + u64::from(dispatch));
    for _ in 0..functions {
        uleb(&mut declarations, IMPORTS.len() as u64);
    }
    if dispatch {
        declarations.push(array + 1);
    }
    section(&mut module, 3, &declarations);
    // the step counter every function adds to, a Break leaving a function, and a JumpLoop's next branch
    let mut globals = vec![
        4, I32, 0x01, 0x41, 0x00, 0x0b, I32, 0x01, 0x41, 0x00, 0x0b, F32, 0x01, 0x43, 0, 0, 0, 0,
        0x0b, I32, 0x01, 0x41, 0x00, 0x0b,
    ];
    let mut exports = Vec::new();
    if dispatch {
        globals[0] += 1;
        globals.extend_from_slice(&[0x64, array, 0]);
        for i in 0..roots.len() {
            globals.push(0xd2); // ref.func
            uleb(&mut globals, (first + i) as u64);
        }
        globals.extend_from_slice(&[0xfb, 0x08, array]); // array.new_fixed
        uleb(&mut globals, roots.len() as u64);
        globals.push(0x0b);
        exports.push(1);
        name(&mut exports, "f0");
        exports.push(0);
        uleb(&mut exports, (IMPORTS.len() + functions) as u64);
    } else {
        uleb(&mut exports, roots.len() as u64);
        for i in 0..roots.len() {
            name(&mut exports, &format!("f{i}"));
            exports.push(0);
            uleb(&mut exports, (first + i) as u64);
        }
    }
    section(&mut module, 6, &globals);
    section(&mut module, 7, &exports);
    let mut code = Vec::new();
    uleb(&mut code, functions as u64 + u64::from(dispatch));
    for body in internal.iter().chain(roots) {
        uleb(&mut code, body.len() as u64);
        code.extend_from_slice(body);
    }
    if dispatch {
        // Forward the three arguments through array.get and return_call_ref.
        let body = [
            0, 0x20, 0, 0x20, 1, 0x20, 2, 0x23, 4, 0x20, 3, 0xfb, 0x0b, array, 0x15, callback, 0x0b,
        ];
        uleb(&mut code, body.len() as u64);
        code.extend_from_slice(&body);
    }
    section(&mut module, 10, &code);
    module
}

/// What the runtime does for compiled code, called from its WebAssembly with the state and program it was
/// handed.
#[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
mod calls {
    use super::super::{Op, Program, access_memory, binary, memory};
    use super::{ARGUMENTS, BINARY_MAX, BINARY_MIN, BINARY_POWER, BINARY_REM, memory_mode};
    use crate::runtime::State;

    // SAFETY for all below: compiled code passes the pointers the runtime handed it for this call
    fn state<'a>(state: *mut u8) -> &'a mut State {
        unsafe { &mut *state.cast::<State>() }
    }

    fn program<'a>(program: *const u8) -> &'a Program {
        unsafe { &*program.cast::<Program>() }
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn jit_read(s: *mut u8, block: i32, offset: i64) -> f32 {
        state(s).read(block, offset)
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn jit_write(s: *mut u8, block: i32, offset: i64, value: f32) {
        state(s).write(block, offset, value);
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn jit_access(
        s: *mut u8,
        mode: i32,
        block: i32,
        offset: i64,
        value: f32,
    ) -> f32 {
        access_memory(state(s), memory_mode(mode), block, offset, value)
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn jit_memory(
        s: *mut u8,
        p: *const u8,
        op: i32,
        a: f32,
        b: f32,
        c: f32,
        d: f32,
        e: f32,
    ) -> f32 {
        let Some(Op::Memory(mode, address)) = program(p)
            .jit_ops
            .get()
            .and_then(|ops| ops.get(op as usize).copied())
        else {
            return 0.0;
        };
        memory(state(s), mode, address, &[a, b, c, d, e])
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn jit_eager(s: *mut u8, p: *const u8, op: i32, count: i32) -> f32 {
        let program = program(p);
        let Some(op) = program
            .jit_ops
            .get()
            .and_then(|ops| ops.get(op as usize).copied())
        else {
            return 0.0;
        };
        let state = state(s);
        let mut values = [0.0; 19];
        let count = (count as usize).min(19);
        values[..count].copy_from_slice(&state.jit_args[..count]);
        program.eager(op, &values, count, state)
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn jit_binary(op: i32, x: f32, y: f32) -> f32 {
        let op = match op {
            BINARY_REM => Op::Rem,
            BINARY_POWER => Op::Power,
            BINARY_MIN => Op::Min,
            BINARY_MAX => Op::Max,
            _ => return 0.0,
        };
        binary(op, x, y)
    }

    /// 0 where the entity was spawned, otherwise its error is in the state.
    #[unsafe(no_mangle)]
    pub extern "C" fn jit_spawn(s: *mut u8, count: i32) -> i32 {
        let state = state(s);
        let count = (count as usize).min(ARGUMENTS);
        if count == 0 {
            return 0;
        }
        let archetype = state.jit_args[0] as usize;
        let values = state.jit_args[1..count].to_vec();
        match state.enqueue(archetype, values) {
            Ok(()) => 0,
            Err(error) => {
                state.execution_error = Some(error);
                1
            }
        }
    }
}
