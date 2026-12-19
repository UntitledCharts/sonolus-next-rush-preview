use crate::{
    data::{RawNode, Result},
    math::{Ease, clamp, lerp},
    runtime::{OPTION_BLOCK, State, TEMPORARY_BLOCK},
};
use std::{
    cell::{OnceCell, RefCell},
    collections::HashMap,
};

mod jit;
pub(crate) use jit::Layout as JitLayout;

const MAX_DEPTH: usize = 256;
pub(crate) const PROGRESS_STEP: usize = 1 << 22;

#[derive(Clone, Copy)]
enum Address {
    Direct,
    Shifted,
    Pointed,
}

#[derive(Clone, Copy)]
enum Memory {
    Get,
    Set,
    Add,
    Subtract,
    Multiply,
    Divide,
    Mod,
    Rem,
    Power,
    Increment(bool),
    Decrement(bool),
}

macro_rules! operations {
    ($($name:ident: $min:literal $(..= $max:literal)?),*; $($variable:ident: $low:literal),* $(,)?) => {
        #[derive(Clone, Copy)]
        enum Op {
            $($name,)* $($variable,)*
            Memory(Memory, Address),
            Ease(Ease),
        }

        fn opcode(name: &str) -> Option<(Op, usize, usize)> {
            let result = match name {
                $(stringify!($name) => (Op::$name, $min, [$min $(, $max)?].into_iter().last().unwrap()),)*
                $(stringify!($variable) => (Op::$variable, $low, usize::MAX),)*
                _ => return memory_opcode(name).or_else(|| Some((Op::Ease(Ease::parse(name)?), 1, 1))),
            };
            Some(result)
        }
    };
}

operations! {
    Abs:1, AddLifeScheduled:2, Arccos:1, Arcsin:1, Arctan:1, Arctan2:2,
    BeatToBPM:1, BeatToStartingBeat:1, BeatToStartingTime:1, BeatToTime:1,
    Block:1, Break:2, Ceil:1, Clamp:3, Copy:5, Cos:1, Cosh:1, DebugLog:1, DebugPause:0,
    Degree:1, DestroyParticleEffect:1, DoWhile:2,
    Draw:11..=14, DrawCurvedB:14..=17, DrawCurvedBT:16..=19, DrawCurvedL:14..=17,
    DrawCurvedLR:16..=19, DrawCurvedR:14..=17, DrawCurvedT:14..=17,
    Equal:2, Floor:1, Frac:1, Greater:2, GreaterOr:2,
    HasEffectClip:1, HasParticleEffect:1, HasSkinSprite:1, If:3,
    Judge:8, JudgeSimple:5, Lerp:3, LerpClamped:3, Less:2, LessOr:2, Log:1,
    Max:2, Min:2, MoveParticleEffect:9, Negate:1, Not:1, NotEqual:2,
    PlayScheduled:3, PlayLoopedScheduled:2, Radian:1, Random:2, RandomInteger:2,
    Remap:5, RemapClamped:5, Round:1, Sign:1, Sin:1, Sinh:1, SpawnParticleEffect:11,
    StopLoopedScheduled:2, StreamGetNextKey:2, StreamGetPreviousKey:2, StreamGetValue:2, StreamHas:2,
    Tan:1, Tanh:1, TimeToScaledTime:1, TimeToStartingScaledTime:1, TimeToStartingTime:1, TimeToTimeScale:1,
    Trunc:1, Unlerp:3, UnlerpClamped:3, While:2;
    Add:0, And:0, Divide:0, Execute:0, Execute0:0, JumpLoop:1, Mod:0, Multiply:0, Or:0, Power:0,
    Rem:0, Spawn:1, Subtract:0, Switch:1, SwitchInteger:1, SwitchIntegerWithDefault:2, SwitchWithDefault:2
}

fn memory_opcode(name: &str) -> Option<(Op, usize, usize)> {
    let (name, address, argc) = if let Some(name) = name.strip_suffix("Shifted") {
        (name, Address::Shifted, 4)
    } else if let Some(name) = name.strip_suffix("Pointed") {
        (name, Address::Pointed, 3)
    } else {
        (name, Address::Direct, 2)
    };
    let (mode, argc) = match name {
        "Get" => (Memory::Get, argc),
        "IncrementPre" => (Memory::Increment(true), argc),
        "IncrementPost" => (Memory::Increment(false), argc),
        "DecrementPre" => (Memory::Decrement(true), argc),
        "DecrementPost" => (Memory::Decrement(false), argc),
        "Set" => (Memory::Set, argc + 1),
        "SetAdd" => (Memory::Add, argc + 1),
        "SetSubtract" => (Memory::Subtract, argc + 1),
        "SetMultiply" => (Memory::Multiply, argc + 1),
        "SetDivide" => (Memory::Divide, argc + 1),
        "SetMod" => (Memory::Mod, argc + 1),
        "SetRem" => (Memory::Rem, argc + 1),
        "SetPower" => (Memory::Power, argc + 1),
        _ => return None,
    };
    Some((Op::Memory(mode, address), argc, argc))
}

#[derive(Clone, Copy)]
enum Offset {
    Fixed(i32),
    Node(usize),
}

#[derive(Clone, Copy)]
enum Scalar {
    Number(f32),
    Temporary(i32),
    Memory { block: u16, offset: i16 },
}

enum Node {
    Value(f32),
    Call(Op, Box<[usize]>),
    ScalarBinary(Op, Scalar, Scalar),
    Select(usize, f32, f32),
    Sequence(Box<[usize]>, f32),
    Read(i32, Offset),
    Write(i32, Offset, usize),
    ReadTemporary(Offset),
    WriteTemporary(Offset, usize),
    WriteTemporaryAndReturn(i32, usize, f32),
    WriteValue(i32, i32, f32),
    DirectMemory(Memory, i32, i32, Option<usize>),
    ShiftedMemory(usize),
}

struct ShiftedMemory {
    mode: Memory,
    block: i32,
    base: i32,
    index: usize,
    stride: i32,
    value: Option<usize>,
}

impl ShiftedMemory {
    fn offset(&self, index: f32) -> i64 {
        i64::from(self.base) + i64::from(index as i32) * i64::from(self.stride)
    }
}

// values a compiled subtree may hold at once; deeper ones run recursively
const STACK: usize = 64;
const SMALL_STACK: usize = 4;

fn stack_depth(shifted_memory: &[ShiftedMemory], code: &[Ins]) -> usize {
    let mut depth = 0usize;
    let mut max = 0;
    for ins in code {
        let (pops, pushes) = match *ins {
            Ins::Pop | Ins::StoreTemporary(_) => (1, 0),
            Ins::StoreValue(..) => (0, 0),
            Ins::ReadAt(_) | Ins::ReadTemporaryAt | Ins::Write(..) | Ins::WriteTemporary(_) => {
                (1, 1)
            }
            Ins::WriteTemporaryAndReturn(..) | Ins::Select(..) | Ins::Unary(_) => (1, 1),
            Ins::WriteAt(_) | Ins::WriteTemporaryAt | Ins::Binary(_) => (2, 1),
            Ins::DirectMemory(.., value) => (usize::from(value), 1),
            Ins::ShiftedMemory(index) => {
                let memory = &shifted_memory[index as usize];
                let value = memory.value.is_some() && !matches!(memory.mode, Memory::Get);
                (1 + usize::from(value), 1)
            }
            Ins::Memory(.., count) | Ins::Eager(_, count) => (usize::from(count), 1),
            _ => (0, 1),
        };
        depth = depth - pops + pushes;
        max = max.max(depth);
    }
    max
}

// One step of a straight subtree compiled to run on a value stack, in the order `straight` runs it.
#[derive(Clone, Copy)]
enum Ins {
    Push(f32),
    Pop,
    StoreTemporary(i32),
    StoreValue(i32, i32, f32),
    Read(i32, i32),
    ReadAt(i32),
    ReadTemporary(i32),
    ReadTemporaryAt,
    Write(i32, i32),
    WriteAt(i32),
    WriteTemporary(i32),
    WriteTemporaryAt,
    WriteTemporaryAndReturn(i32, f32),
    WriteValue(i32, i32, f32),
    DirectMemory(Memory, i32, i32, bool),
    ShiftedMemory(u32),
    Scalar(Op, Scalar, Scalar),
    Binary(Op),
    Select(f32, f32),
    Memory(Memory, Address, u8),
    Unary(Op),
    Eager(Op, u8),
}

pub struct Program {
    nodes: Vec<Node>,
    shifted_memory: Vec<ShiftedMemory>,
    code: Vec<Ins>,
    // where each compiled straight subtree starts in `code` and how many steps it has, or u32::MAX
    // and whether it fits the small stack
    entries: Vec<(u32, u32, bool)>,
    // For a subtree without branches, loops or faults: its step count in the low 32 bits and its
    // height above them, so `eval` can charge it once and run it without per-node checks. 0 otherwise.
    straight: Vec<u64>,
    jit: RefCell<JitState>,
    // Set once each and only read after, so threads sharing the program read them without borrowing: the
    // operations compiled code hands back to the runtime, by index, and per node the function table index of
    // its compiled callback and the most steps it can take.
    jit_ops: OnceCell<Vec<Op>>,
    jit_dispatch: OnceCell<u32>,
    jit_compiled: OnceCell<HashMap<usize, (u32, Option<u64>)>>,
}

/// What the runtime keeps while it compiles callbacks and until the page has instantiated them.
#[derive(Default)]
struct JitState {
    // operations compiled code hands back to the runtime, by index
    ops: Vec<Op>,
    // the callbacks of the module made last, in its order, waiting to be attached
    pending: Vec<(usize, Option<u64>)>,
    // whether a module was made, so it is not made again
    built: bool,
}

// a subtree is only run straight when it cannot come near the call depth limit
const STRAIGHT_MARGIN: usize = 4;
const STRAIGHT_MAX_STEPS: u64 = 1 << 24;

// Keep the value and control-flow tag in one WebAssembly return register.
#[derive(Clone, Copy)]
#[repr(transparent)]
struct Eval(u64);

impl Eval {
    const FAULT: u32 = 1;
    const BREAK_BASE: u32 = 2;

    fn number(value: f32) -> Self {
        Self(u64::from(value.to_bits()))
    }

    fn offset(value: i32) -> Self {
        Self(u64::from(value as u32))
    }

    fn branch(count: usize, value: f32) -> Self {
        // A break deeper than the call limit can only escape the callback.
        let count = count.min((u32::MAX - Self::BREAK_BASE) as usize) as u32;
        Self((u64::from(count + Self::BREAK_BASE) << 32) | u64::from(value.to_bits()))
    }

    #[cold]
    fn fault(state: &mut State, message: impl Into<String>) -> Self {
        state.execution_error = Some(message.into());
        Self(u64::from(Self::FAULT) << 32)
    }

    fn tag(self) -> u32 {
        (self.0 >> 32) as u32
    }

    fn value(self) -> f32 {
        f32::from_bits(self.0 as u32)
    }

    fn as_offset(self) -> i64 {
        i64::from(self.0 as i32)
    }
}

macro_rules! checked {
    ($expression:expr) => {{
        let result = $expression;
        if result.tag() != 0 {
            return result;
        }
        result
    }};
}

impl Scalar {
    fn from_node(node: &Node) -> Option<Self> {
        match node {
            Node::Value(value) => Some(Self::Number(*value)),
            Node::ReadTemporary(Offset::Fixed(offset)) => Some(Self::Temporary(*offset)),
            Node::Read(block, Offset::Fixed(offset)) => Some(Self::Memory {
                block: u16::try_from(*block).ok()?,
                offset: i16::try_from(*offset).ok()?,
            }),
            _ => None,
        }
    }

    fn steps(self) -> usize {
        match self {
            Self::Number(_) => 1,
            Self::Temporary(_) | Self::Memory { .. } => 3,
        }
    }

    fn read(self, state: &State) -> f32 {
        match self {
            Self::Number(value) => value,
            Self::Temporary(offset) => state.read_temporary(offset),
            Self::Memory { block, offset } => state.read(i32::from(block), i64::from(offset)),
        }
    }

    fn eval<const LOADING: bool>(self, state: &mut State, depth: usize) -> Eval {
        if depth > MAX_DEPTH || (depth == MAX_DEPTH && !matches!(self, Self::Number(_))) {
            checked!(Program::steps::<LOADING>(state, 1));
            return Eval::fault(state, "Watch call depth limit exceeded");
        }
        checked!(Program::steps::<LOADING>(state, self.steps()));
        Eval::number(self.read(state))
    }
}

fn flag(value: bool) -> f32 {
    if value { 1.0 } else { 0.0 }
}

fn modulo(a: f32, b: f32) -> f32 {
    a - (a / b).floor() * b
}

impl Program {
    pub fn new(nodes: Vec<RawNode>) -> Result<Self> {
        let count = nodes.len();
        // Engines use about a hundred instructions across many nodes, so match each name once.
        let mut opcodes: HashMap<String, Option<(Op, usize, usize)>> = HashMap::new();
        let mut nodes = nodes
            .into_iter()
            .enumerate()
            .map(|(i, node)| {
                Ok(match node {
                    RawNode::Value { value } => Node::Value(value),
                    RawNode::Call { func, args } => {
                        let found = match opcodes.get(&*func) {
                            Some(&found) => found,
                            None => *opcodes.entry(func.to_string()).or_insert(opcode(&func)),
                        };
                        let (op, min, max) = found.ok_or_else(|| {
                            format!("Unsupported Watch instruction {func} at node {i}")
                        })?;
                        if !(min..=max).contains(&args.len()) || args.iter().any(|&x| x >= count) {
                            return Err(format!("Invalid arguments to {func} at node {i}"));
                        }
                        Node::Call(op, args.into_boxed_slice())
                    }
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let mut shifted_memory = Vec::new();
        for index in 0..nodes.len() {
            let Node::Call(Op::Memory(mode, address), args) = &nodes[index] else {
                continue;
            };
            let Node::Value(block) = nodes[args[0]] else {
                continue;
            };
            let id = block as i32;
            if id as f32 != block {
                continue;
            }
            match address {
                Address::Pointed => continue,
                Address::Shifted => {
                    let (Node::Value(base), Node::Value(stride)) =
                        (&nodes[args[1]], &nodes[args[3]])
                    else {
                        continue;
                    };
                    let memory = ShiftedMemory {
                        mode: *mode,
                        block: id,
                        base: *base as i32,
                        index: args[2],
                        stride: *stride as i32,
                        value: args.get(4).copied(),
                    };
                    nodes[index] = Node::ShiftedMemory(shifted_memory.len());
                    shifted_memory.push(memory);
                    continue;
                }
                Address::Direct => (),
            }
            let offset = match nodes[args[1]] {
                Node::Value(offset) => Offset::Fixed(offset as i32),
                _ => Offset::Node(args[1]),
            };
            match mode {
                Memory::Get if id == TEMPORARY_BLOCK => nodes[index] = Node::ReadTemporary(offset),
                Memory::Get => nodes[index] = Node::Read(id, offset),
                Memory::Set => {
                    let value = args[2];
                    nodes[index] = match (offset, &nodes[value]) {
                        (Offset::Fixed(offset), Node::Value(value)) => {
                            Node::WriteValue(id, offset, *value)
                        }
                        _ if id == TEMPORARY_BLOCK => Node::WriteTemporary(offset, value),
                        _ => Node::Write(id, offset, value),
                    };
                }
                _ => {
                    if let Offset::Fixed(offset) = offset {
                        nodes[index] = Node::DirectMemory(*mode, id, offset, args.get(2).copied());
                    }
                }
            }
        }
        for index in 0..nodes.len() {
            let Node::Call(op, args) = &nodes[index] else {
                continue;
            };
            match op {
                Op::If => {
                    if let (Node::Value(yes), Node::Value(no)) = (&nodes[args[1]], &nodes[args[2]])
                    {
                        nodes[index] = Node::Select(args[0], *yes, *no);
                    }
                    continue;
                }
                Op::Execute => {
                    if let Some((&last, body)) = args.split_last()
                        && let Node::Value(value) = nodes[last]
                    {
                        nodes[index] = if let &[statement] = body
                            && let Node::WriteTemporary(Offset::Fixed(offset), input) =
                                nodes[statement]
                        {
                            Node::WriteTemporaryAndReturn(offset, input, value)
                        } else {
                            Node::Sequence(body.into(), value)
                        };
                    }
                    continue;
                }
                _ => (),
            }
            let &[left, right] = args.as_ref() else {
                continue;
            };
            if matches!(
                op,
                Op::Add
                    | Op::Subtract
                    | Op::Multiply
                    | Op::Divide
                    | Op::Mod
                    | Op::Rem
                    | Op::Power
                    | Op::Equal
                    | Op::NotEqual
                    | Op::Greater
                    | Op::GreaterOr
                    | Op::Less
                    | Op::LessOr
                    | Op::Min
                    | Op::Max
            ) && let (Some(left), Some(right)) = (
                Scalar::from_node(&nodes[left]),
                Scalar::from_node(&nodes[right]),
            ) {
                nodes[index] = Node::ScalarBinary(*op, left, right);
            }
        }
        let mut program = Self {
            nodes,
            shifted_memory,
            code: Vec::new(),
            entries: Vec::new(),
            straight: Vec::new(),
            jit: RefCell::default(),
            jit_ops: OnceCell::new(),
            jit_dispatch: OnceCell::new(),
            jit_compiled: OnceCell::new(),
        };
        program.straight = program.straight_costs();
        program.compile_straight();
        Ok(program)
    }

    fn straight_costs(&self) -> Vec<u64> {
        const UNKNOWN: u64 = u64::MAX;
        const VISITING: u64 = u64::MAX - 1;
        let mut costs = vec![UNKNOWN; self.nodes.len()];
        // nodes are visited after their children, without recursion, so deep trees cannot overflow the stack
        let mut stack = Vec::new();
        for root in 0..self.nodes.len() {
            if costs[root] != UNKNOWN {
                continue;
            }
            stack.push(root);
            while let Some(&node) = stack.last() {
                if costs[node] == UNKNOWN {
                    costs[node] = VISITING;
                    let before = stack.len();
                    self.children(node, |child| {
                        if costs[child] == UNKNOWN {
                            stack.push(child);
                        }
                    });
                    if stack.len() > before {
                        continue;
                    }
                }
                stack.pop();
                if costs[node] == VISITING {
                    costs[node] = self.straight_cost(node, &costs).unwrap_or(0);
                }
            }
        }
        costs
    }

    // Compiles the straight subtrees that branching code runs, so they run as one loop.
    fn compile_straight(&mut self) {
        let count = self.nodes.len();
        // A root is unused or entered from at least one branching parent.
        let mut used = vec![false; count];
        let mut entered = vec![false; count];
        for node in 0..count {
            let branching = self.straight[node] == 0;
            self.children(node, |child| {
                used[child] = true;
                entered[child] |= branching;
            });
        }
        let mut code = Vec::new();
        let mut entries = vec![(u32::MAX, 0, false); count];
        for node in 0..count {
            if self.straight[node] == 0 || !(entered[node] || !used[node]) {
                continue;
            }
            if let Node::Select(test, ..) = self.nodes[node]
                && matches!(self.nodes[test], Node::ScalarBinary(..))
            {
                continue;
            }
            let start = code.len();
            self.emit(node, &mut code);
            let depth = stack_depth(&self.shifted_memory, &code[start..]);
            if code.len() - start < 2 || code.len() > u32::MAX as usize / 2 || depth > STACK {
                // a single step gains nothing over the recursive path
                code.truncate(start);
                continue;
            }
            entries[node] = (
                start as u32,
                (code.len() - start) as u32,
                depth <= SMALL_STACK,
            );
        }
        self.code = code;
        self.entries = entries;
    }

    // Statements in straight sequences still pay their original step cost.
    fn emit_discard(&self, node: usize, code: &mut Vec<Ins>) {
        match self.nodes[node] {
            Node::WriteTemporary(Offset::Fixed(at), value)
            | Node::WriteTemporaryAndReturn(at, value, _) => {
                self.emit(value, code);
                code.push(Ins::StoreTemporary(at));
            }
            Node::WriteValue(block, at, value) => code.push(Ins::StoreValue(block, at, value)),
            Node::Value(_) => {}
            _ => {
                self.emit(node, code);
                code.push(Ins::Pop);
            }
        }
    }

    fn emit(&self, node: usize, code: &mut Vec<Ins>) {
        match &self.nodes[node] {
            Node::Value(value) => code.push(Ins::Push(*value)),
            Node::Call(op, args) => {
                use Op::*;
                match op {
                    Execute | Execute0 => {
                        for (i, &arg) in args.iter().enumerate() {
                            if i + 1 < args.len() || matches!(op, Execute0) {
                                self.emit_discard(arg, code);
                            } else {
                                self.emit(arg, code);
                            }
                        }
                        if args.is_empty() || matches!(op, Execute0) {
                            code.push(Ins::Push(0.0));
                        }
                    }
                    Add | Subtract | Multiply | Divide | Mod | Rem | Power => {
                        let Some((&first, rest)) = args.split_first() else {
                            let value = flag(matches!(op, Multiply | Divide | Power));
                            return code.push(Ins::Push(value));
                        };
                        self.emit(first, code);
                        for &arg in rest {
                            self.emit(arg, code);
                            code.push(Ins::Binary(*op));
                        }
                    }
                    Memory(mode, address) => {
                        let args = &args[..args.len().min(5)];
                        for &arg in args {
                            self.emit(arg, code);
                        }
                        code.push(Ins::Memory(*mode, *address, args.len() as u8));
                    }
                    Equal | NotEqual | Greater | GreaterOr | Less | LessOr | Min | Max => {
                        self.emit(args[0], code);
                        self.emit(args[1], code);
                        code.push(Ins::Binary(*op));
                    }
                    _ if args.len() == 1 && Self::is_unary(*op) => {
                        self.emit(args[0], code);
                        code.push(Ins::Unary(*op));
                    }
                    _ => {
                        let args = &args[..args.len().min(19)];
                        for &arg in args {
                            self.emit(arg, code);
                        }
                        code.push(Ins::Eager(*op, args.len() as u8));
                    }
                }
            }
            Node::Select(test, yes, no) => {
                self.emit(*test, code);
                code.push(Ins::Select(*yes, *no));
            }
            Node::Sequence(body, value) => {
                for &instruction in body.iter() {
                    self.emit_discard(instruction, code);
                }
                code.push(Ins::Push(*value));
            }
            Node::ScalarBinary(op, left, right) => code.push(Ins::Scalar(*op, *left, *right)),
            Node::Read(block, at) => match at {
                Offset::Fixed(at) => code.push(Ins::Read(*block, *at)),
                Offset::Node(at) => {
                    self.emit(*at, code);
                    code.push(Ins::ReadAt(*block));
                }
            },
            Node::ReadTemporary(at) => match at {
                Offset::Fixed(at) => code.push(Ins::ReadTemporary(*at)),
                Offset::Node(at) => {
                    self.emit(*at, code);
                    code.push(Ins::ReadTemporaryAt);
                }
            },
            Node::Write(block, at, value) => match at {
                Offset::Fixed(at) => {
                    self.emit(*value, code);
                    code.push(Ins::Write(*block, *at));
                }
                Offset::Node(at) => {
                    self.emit(*at, code);
                    self.emit(*value, code);
                    code.push(Ins::WriteAt(*block));
                }
            },
            Node::WriteTemporary(at, value) => match at {
                Offset::Fixed(at) => {
                    self.emit(*value, code);
                    code.push(Ins::WriteTemporary(*at));
                }
                Offset::Node(at) => {
                    self.emit(*at, code);
                    self.emit(*value, code);
                    code.push(Ins::WriteTemporaryAt);
                }
            },
            Node::WriteTemporaryAndReturn(at, input, result) => {
                self.emit(*input, code);
                code.push(Ins::WriteTemporaryAndReturn(*at, *result));
            }
            Node::WriteValue(block, at, value) => code.push(Ins::WriteValue(*block, *at, *value)),
            Node::DirectMemory(op, block, at, value) => {
                if let Some(value) = value {
                    self.emit(*value, code);
                }
                code.push(Ins::DirectMemory(*op, *block, *at, value.is_some()));
            }
            Node::ShiftedMemory(index) => {
                let memory = &self.shifted_memory[*index];
                self.emit(memory.index, code);
                if let Some(value) = memory.value
                    && !matches!(memory.mode, Memory::Get)
                {
                    self.emit(value, code);
                }
                code.push(Ins::ShiftedMemory(*index as u32));
            }
        }
    }

    // Runs a compiled straight subtree, the same way `straight` would.
    // N is the stack's size: most code needs few values, and a small stack costs less to set up
    fn run_code<const N: usize>(&self, start: usize, len: usize, state: &mut State) -> f32 {
        let mut stack = [0.0f32; N];
        let mut top = 0usize;
        macro_rules! pop {
            () => {{
                top -= 1;
                stack[top]
            }};
        }
        for ins in &self.code[start..start + len] {
            let value = match *ins {
                Ins::Push(value) => value,
                Ins::StoreTemporary(at) => {
                    state.write_temporary(at, pop!());
                    continue;
                }
                Ins::Pop => {
                    top -= 1;
                    continue;
                }
                Ins::Read(block, at) => state.read(block, i64::from(at)),
                Ins::ReadAt(block) => {
                    let at = i64::from(pop!() as i32);
                    state.read(block, at)
                }
                Ins::ReadTemporary(at) => state.read_temporary(at),
                Ins::ReadTemporaryAt => {
                    let at = i64::from(pop!() as i32);
                    state.read_temporary(at as i32)
                }
                Ins::Write(block, at) => {
                    let value = pop!();
                    state.write(block, i64::from(at), value);
                    value
                }
                Ins::WriteAt(block) => {
                    let value = pop!();
                    let at = i64::from(pop!() as i32);
                    state.write(block, at, value);
                    value
                }
                Ins::WriteTemporary(at) => {
                    let value = pop!();
                    state.write_temporary(at, value);
                    value
                }
                Ins::WriteTemporaryAt => {
                    let value = pop!();
                    let at = i64::from(pop!() as i32);
                    state.write_temporary(at as i32, value);
                    value
                }
                Ins::WriteTemporaryAndReturn(at, result) => {
                    let value = pop!();
                    state.write_temporary(at, value);
                    result
                }
                Ins::WriteValue(block, at, value) | Ins::StoreValue(block, at, value) => {
                    if block == TEMPORARY_BLOCK {
                        state.write_temporary(at, value);
                    } else {
                        state.write(block, i64::from(at), value);
                    }
                    if matches!(ins, Ins::StoreValue(..)) {
                        continue;
                    }
                    value
                }
                Ins::DirectMemory(op, block, at, has_value) => {
                    let value = if has_value { pop!() } else { 0.0 };
                    access_memory(state, op, block, i64::from(at), value)
                }
                Ins::ShiftedMemory(index) => {
                    let memory = &self.shifted_memory[index as usize];
                    if matches!(memory.mode, Memory::Get) {
                        let at = memory.offset(pop!());
                        state.read(memory.block, at)
                    } else {
                        let value = if memory.value.is_some() { pop!() } else { 0.0 };
                        let at = memory.offset(pop!());
                        access_memory(state, memory.mode, memory.block, at, value)
                    }
                }
                Ins::Scalar(op, left, right) => binary(op, left.read(state), right.read(state)),
                Ins::Binary(op) => {
                    let right = pop!();
                    let left = pop!();
                    binary(op, left, right)
                }
                Ins::Select(yes, no) => {
                    if pop!() != 0.0 {
                        yes
                    } else {
                        no
                    }
                }
                Ins::Memory(mode, address, count) => {
                    let mut values = [0.0; 5];
                    top -= usize::from(count);
                    values[..usize::from(count)]
                        .copy_from_slice(&stack[top..top + usize::from(count)]);
                    memory(state, mode, address, &values)
                }
                Ins::Unary(op) => {
                    let x = pop!();
                    Self::unary(op, x, state)
                }
                Ins::Eager(op, count) => {
                    let mut values = [0.0; 19];
                    top -= usize::from(count);
                    values[..usize::from(count)]
                        .copy_from_slice(&stack[top..top + usize::from(count)]);
                    self.eager(op, &values, usize::from(count), state)
                }
            };
            stack[top] = value;
            top += 1;
        }
        stack[top - 1]
    }

    fn children(&self, node: usize, mut visit: impl FnMut(usize)) {
        let offset = |offset: &Offset, visit: &mut dyn FnMut(usize)| {
            if let Offset::Node(node) = offset {
                visit(*node);
            }
        };
        match &self.nodes[node] {
            Node::Value(_) | Node::ScalarBinary(..) | Node::WriteValue(..) => (),
            Node::Call(_, args) | Node::Sequence(args, _) => args.iter().copied().for_each(visit),
            Node::Select(test, ..) => visit(*test),
            Node::Read(_, at) | Node::ReadTemporary(at) => offset(at, &mut visit),
            Node::Write(_, at, value) | Node::WriteTemporary(at, value) => {
                offset(at, &mut visit);
                visit(*value);
            }
            Node::WriteTemporaryAndReturn(_, input, _) => visit(*input),
            Node::DirectMemory(.., value) => value.iter().copied().for_each(visit),
            Node::ShiftedMemory(index) => {
                let memory = &self.shifted_memory[*index];
                visit(memory.index);
                memory.value.iter().copied().for_each(visit);
            }
        }
    }

    // The steps `eval` charges for a node and its height, when every node under it is straight.
    fn straight_cost(&self, node: usize, costs: &[u64]) -> Option<u64> {
        let child = |node: usize| -> Option<(u64, u64)> {
            let cost = *costs.get(node)?;
            // 0 is not straight, and a node still being visited is part of a cycle
            if cost == 0 || cost >= u64::MAX - 1 {
                return None;
            }
            Some((cost & 0xffff_ffff, cost >> 32))
        };
        let offset = |offset: &Offset| match offset {
            Offset::Fixed(_) => Some((2, 0)),
            Offset::Node(node) => child(*node).map(|(steps, height)| (steps + 1, height)),
        };
        let all = |nodes: &[usize]| {
            nodes.iter().try_fold((0, 0), |(steps, height), &node| {
                let (s, h) = child(node)?;
                Some((steps + s, u64::max(height, h)))
            })
        };
        let (steps, height) = match &self.nodes[node] {
            Node::Value(_) => (1, 0),
            Node::Call(op, args) => {
                use Op::*;
                if matches!(
                    op,
                    If | And
                        | Or
                        | Block
                        | Break
                        | While
                        | DoWhile
                        | JumpLoop
                        | Switch
                        | SwitchWithDefault
                        | SwitchInteger
                        | SwitchIntegerWithDefault
                        | Spawn
                ) {
                    return None;
                }
                let (steps, height) = all(args)?;
                (1 + steps, height)
            }
            Node::Select(test, ..) => {
                let (steps, height) = child(*test)?;
                (2 + steps, height)
            }
            Node::Sequence(body, _) => {
                let (steps, height) = all(body)?;
                (2 + steps, height)
            }
            Node::ScalarBinary(_, left, right) => (1 + (left.steps() + right.steps()) as u64, 0),
            Node::Read(_, at) | Node::ReadTemporary(at) => {
                let (steps, height) = offset(at)?;
                (1 + steps, height)
            }
            Node::Write(_, at, value) | Node::WriteTemporary(at, value) => {
                let (offset_steps, offset_height) = offset(at)?;
                let (steps, height) = child(*value)?;
                (1 + offset_steps + steps, u64::max(offset_height, height))
            }
            Node::WriteTemporaryAndReturn(_, input, _) => {
                let (steps, height) = child(*input)?;
                (5 + steps, height + 1)
            }
            Node::WriteValue(..) => (4, 0),
            Node::DirectMemory(.., value) => {
                let (steps, height) = value.map_or(Some((0, 0)), child)?;
                (3 + steps, height)
            }
            Node::ShiftedMemory(index) => {
                let memory = &self.shifted_memory[*index];
                let (index_steps, index_height) = child(memory.index)?;
                let (value_steps, value_height) = match memory.value {
                    Some(value) if !matches!(memory.mode, Memory::Get) => child(value)?,
                    _ => (0, 0),
                };
                (
                    4 + index_steps + value_steps,
                    u64::max(index_height, value_height),
                )
            }
        };
        let height = height + 1;
        (steps < STRAIGHT_MAX_STEPS && height + (STRAIGHT_MARGIN as u64) < MAX_DEPTH as u64)
            .then_some(steps | (height << 32))
    }

    // Runs a straight subtree whose steps were already charged. Nothing in it can fault or branch.
    fn straight(&self, node: usize, state: &mut State) -> f32 {
        let offset = |state: &mut State, offset: Offset| match offset {
            Offset::Fixed(offset) => i64::from(offset),
            Offset::Node(node) => i64::from(self.straight(node, state) as i32),
        };
        match &self.nodes[node] {
            Node::Value(value) => *value,
            Node::Call(op, args) => {
                use Op::*;
                match op {
                    Execute | Execute0 => {
                        let mut value = 0.0;
                        for &arg in args.iter() {
                            value = self.straight(arg, state);
                        }
                        if matches!(op, Execute) { value } else { 0.0 }
                    }
                    Add | Subtract | Multiply | Divide | Mod | Rem | Power => {
                        let Some((&first, rest)) = args.split_first() else {
                            return flag(matches!(op, Multiply | Divide | Power));
                        };
                        let mut value = self.straight(first, state);
                        for &arg in rest {
                            value = binary(*op, value, self.straight(arg, state));
                        }
                        value
                    }
                    Memory(mode, address) => {
                        let mut values = [0.0; 5];
                        for (&id, value) in args.iter().zip(&mut values) {
                            *value = self.straight(id, state);
                        }
                        memory(state, *mode, *address, &values)
                    }
                    _ => {
                        let mut values = [0.0; 19];
                        for (&id, value) in args.iter().zip(&mut values) {
                            *value = self.straight(id, state);
                        }
                        self.eager(*op, &values, args.len(), state)
                    }
                }
            }
            Node::Select(test, yes, no) => {
                let condition = match self.nodes[*test] {
                    Node::ScalarBinary(op, left, right) => {
                        binary(op, left.read(state), right.read(state))
                    }
                    _ => self.straight(*test, state),
                };
                if condition != 0.0 { *yes } else { *no }
            }
            Node::Sequence(body, value) => {
                for &instruction in body.iter() {
                    self.straight(instruction, state);
                }
                *value
            }
            Node::ScalarBinary(op, left, right) => binary(*op, left.read(state), right.read(state)),
            Node::Read(block, at) => {
                let at = offset(state, *at);
                state.read(*block, at)
            }
            Node::Write(block, at, value) => {
                let at = offset(state, *at);
                let value = self.straight(*value, state);
                state.write(*block, at, value);
                value
            }
            Node::ReadTemporary(at) => {
                let at = offset(state, *at);
                state.read_temporary(at as i32)
            }
            Node::WriteTemporaryAndReturn(at, input, result) => {
                let input = self.straight(*input, state);
                state.write_temporary(*at, input);
                *result
            }
            Node::WriteTemporary(at, value) => {
                let at = offset(state, *at);
                let value = self.straight(*value, state);
                state.write_temporary(at as i32, value);
                value
            }
            Node::WriteValue(block, at, value) => {
                if *block == TEMPORARY_BLOCK {
                    state.write_temporary(*at, *value);
                } else {
                    state.write(*block, i64::from(*at), *value);
                }
                *value
            }
            Node::DirectMemory(op, block, at, value) => {
                let value = value.map_or(0.0, |node| self.straight(node, state));
                access_memory(state, *op, *block, i64::from(*at), value)
            }
            Node::ShiftedMemory(index) => {
                let memory = &self.shifted_memory[*index];
                let at = memory.offset(self.straight(memory.index, state));
                if matches!(memory.mode, self::Memory::Get) {
                    return state.read(memory.block, at);
                }
                let value = memory.value.map_or(0.0, |node| self.straight(node, state));
                access_memory(state, memory.mode, memory.block, at, value)
            }
        }
    }

    // Charges a straight subtree's steps at once, when the budget and call depth leave room for it.
    #[inline(always)]
    fn try_straight<const LOADING: bool>(
        &self,
        node: usize,
        state: &mut State,
        depth: usize,
    ) -> Option<f32> {
        let cost = *self.straight.get(node)?;
        if cost == 0 || depth + (cost >> 32) as usize + STRAIGHT_MARGIN >= MAX_DEPTH {
            return None;
        }
        let steps = (cost & 0xffff_ffff) as usize;
        if LOADING {
            // progress is reported once the steps are charged, as `steps` would
            let total = state.instructions + steps;
            if total > state.instruction_limit {
                return None;
            }
            if total / PROGRESS_STEP != state.instructions / PROGRESS_STEP {
                let completed = total / PROGRESS_STEP * PROGRESS_STEP;
                crate::report_progress(
                    (state.loaded + completed as u64) as f64 / state.load_estimate as f64,
                );
            }
            state.instructions = total;
        } else {
            state.instructions_remaining = state.instructions_remaining.checked_sub(steps)?;
        }
        let (start, len, small) = self.entries[node];
        Some(if start == u32::MAX {
            self.straight(node, state)
        } else if small {
            self.run_code::<SMALL_STACK>(start as usize, len as usize, state)
        } else {
            self.run_code::<STACK>(start as usize, len as usize, state)
        })
    }

    pub fn option_usage(&self, option_count: usize) -> Vec<bool> {
        let mut used = vec![false; option_count];
        let value = |index| match self.nodes.get(index) {
            Some(Node::Value(value)) => Some(*value),
            _ => None,
        };
        for node in &self.nodes {
            let static_read = match node {
                Node::Read(OPTION_BLOCK, Offset::Fixed(offset)) => Some(i64::from(*offset)),
                Node::Read(OPTION_BLOCK, Offset::Node(_)) => return vec![true; option_count],
                Node::DirectMemory(_, OPTION_BLOCK, offset, _) => Some(i64::from(*offset)),
                Node::ShiftedMemory(index) => {
                    let memory = &self.shifted_memory[*index];
                    if memory.block != OPTION_BLOCK || matches!(memory.mode, Memory::Set) {
                        continue;
                    }
                    let Some(index) = value(memory.index) else {
                        return vec![true; option_count];
                    };
                    Some(memory.offset(index))
                }
                _ => None,
            };
            if let Some(index) = static_read.and_then(|offset| usize::try_from(offset).ok())
                && let Some(usage) = used.get_mut(index)
            {
                *usage = true;
            }
            let Node::Call(op, args) = node else { continue };
            match op {
                Op::Memory(_, Address::Pointed) => return vec![true; option_count],
                Op::Memory(Memory::Set, _) => (),
                Op::Memory(_, address) => match value(args[0]).map(|block| block as i32) {
                    Some(OPTION_BLOCK) => {
                        let Some(offset) = value(args[1]) else {
                            return vec![true; option_count];
                        };
                        let offset = i64::from(offset as i32);
                        let offset = if matches!(address, Address::Shifted) {
                            let (Some(index), Some(stride)) = (value(args[2]), value(args[3]))
                            else {
                                return vec![true; option_count];
                            };
                            offset + i64::from(index as i32) * i64::from(stride as i32)
                        } else {
                            offset
                        };
                        if let Ok(index) = usize::try_from(offset)
                            && let Some(usage) = used.get_mut(index)
                        {
                            *usage = true;
                        }
                    }
                    None => return vec![true; option_count],
                    _ => (),
                },
                Op::Copy if value(args[0]).is_none_or(|block| block as i32 == OPTION_BLOCK) => {
                    return vec![true; option_count];
                }
                _ => (),
            }
        }
        used
    }

    pub fn run(&self, index: usize, state: &mut State) -> Result<f32> {
        // compiled code runs callbacks outside loading, which reports its progress as it goes
        #[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
        if state.load_estimate == 0 {
            let compiled = self
                .jit_compiled
                .get()
                .and_then(|compiled| compiled.get(&index).copied());
            // a callback without loops only runs compiled where its steps cannot run out
            if let Some((function, bound)) = compiled
                && bound.is_none_or(|bound| bound <= state.instruction_limit as u64)
            {
                return self.run_compiled(function, state);
            }
        }
        let result = if state.load_estimate > 0 {
            self.eval::<true>(index, state, 0)
        } else {
            state.instructions_remaining = state.instruction_limit;
            self.eval::<false>(index, state, 0)
        };
        match result.tag() {
            0 => Ok(result.value()),
            Eval::FAULT => Err(state
                .execution_error
                .take()
                .expect("Watch fault has an error")),
            _ => Err("Break escaped the Watch callback".into()),
        }
    }

    #[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
    fn run_compiled(&self, function: u32, state: &mut State) -> Result<f32> {
        type Callback = unsafe extern "C" fn(*mut State, *const Program, i32) -> f32;
        let limit = state.instruction_limit;
        state.jit_status = 0;
        state.jit_steps = 0;
        // SAFETY: the page put the compiled callback at this index of the function table, with this signature
        let remaining = limit.min(i32::MAX as usize) as i32;
        let value = if let Some(&base) = self.jit_dispatch.get() {
            type Dispatch = unsafe extern "C" fn(*mut State, *const Program, i32, u32) -> f32;
            let dispatch = unsafe { std::mem::transmute::<usize, Dispatch>(base as usize) };
            unsafe { dispatch(state, self, remaining, function) }
        } else {
            let callback = unsafe { std::mem::transmute::<usize, Callback>(function as usize) };
            unsafe { callback(state, self, remaining) }
        };
        let steps = usize::try_from(state.jit_steps).unwrap_or(usize::MAX);
        if state.jit_status == jit::STATUS_FAULT {
            return Err(state
                .execution_error
                .take()
                .unwrap_or_else(|| "Watch fault".into()));
        }
        if state.jit_status == jit::STATUS_LIMIT || steps > limit {
            return Err("Watch execution limit exceeded".into());
        }
        state.instructions_remaining = limit - steps;
        Ok(value)
    }

    /// Compiles `roots`, the callbacks the runtime calls outside loading, into a WebAssembly module, once
    /// per program. Empty where it was made already or nothing compiles.
    pub fn jit_module(&self, roots: &[usize], layout: JitLayout) -> Vec<u8> {
        if self.jit.borrow().built {
            return Vec::new();
        }
        let mut seen = std::collections::HashSet::new();
        let roots: Vec<usize> = roots
            .iter()
            .copied()
            .filter(|&root| seen.insert(root))
            .collect();
        let (module, compiled) = self.compile_module(&roots, layout);
        let mut jit = self.jit.borrow_mut();
        jit.built = true;
        let _ = self.jit_ops.set(std::mem::take(&mut jit.ops));
        jit.pending = compiled
            .iter()
            .map(|function| (function.root, function.bound))
            .collect();
        module
    }

    /// Runs the callbacks of the last module from the function table, from `base` on in its order.
    pub fn jit_attach(&self, base: u32) {
        let pending = std::mem::take(&mut self.jit.borrow_mut().pending);
        let base = if jit::dispatch(pending.len()) {
            let _ = self.jit_dispatch.set(base);
            0
        } else {
            base
        };
        let compiled = pending
            .into_iter()
            .enumerate()
            .map(|(i, (root, bound))| (root, (base + i as u32, bound)))
            .collect();
        let _ = self.jit_compiled.set(compiled);
    }

    /// Whether any callback runs compiled.
    pub fn jit_active(&self) -> bool {
        self.jit_compiled
            .get()
            .is_some_and(|compiled| !compiled.is_empty())
    }

    // an operation's index in the table compiled code hands back to the runtime
    fn jit_op(&self, op: Op) -> i32 {
        let mut jit = self.jit.borrow_mut();
        jit.ops.push(op);
        (jit.ops.len() - 1) as i32
    }

    #[inline]
    fn steps<const LOADING: bool>(state: &mut State, count: usize) -> Eval {
        if !LOADING {
            let Some(remaining) = state.instructions_remaining.checked_sub(count) else {
                return Eval::fault(state, "Watch execution limit exceeded");
            };
            state.instructions_remaining = remaining;
            return Eval::number(0.0);
        }
        state.instructions += count;
        if state.instructions % PROGRESS_STEP < count {
            let completed = state.instructions / PROGRESS_STEP * PROGRESS_STEP;
            crate::report_progress(
                (state.loaded + completed as u64) as f64 / state.load_estimate as f64,
            );
        }
        if state.instructions > state.instruction_limit {
            return Eval::fault(state, "Watch execution limit exceeded");
        }
        Eval::number(0.0)
    }

    #[inline(always)]
    fn memory_offset<const LOADING: bool>(
        &self,
        state: &mut State,
        offset: Offset,
        depth: usize,
    ) -> Eval {
        if depth == MAX_DEPTH {
            return Eval::fault(state, "Watch call depth limit exceeded");
        }
        match offset {
            Offset::Fixed(offset) => {
                checked!(Self::steps::<LOADING>(state, 2));
                Eval::offset(offset)
            }
            Offset::Node(node) => {
                checked!(Self::steps::<LOADING>(state, 1));
                Eval::offset(checked!(self.eval::<LOADING>(node, state, depth + 1)).value() as i32)
            }
        }
    }

    fn eval<const LOADING: bool>(&self, node: usize, state: &mut State, depth: usize) -> Eval {
        if let Some(value) = self.try_straight::<LOADING>(node, state, depth) {
            return Eval::number(value);
        }
        checked!(Self::steps::<LOADING>(state, 1));
        if depth > MAX_DEPTH {
            return Eval::fault(state, "Watch call depth limit exceeded");
        }
        let (op, args) = match self.nodes.get(node) {
            Some(Node::Value(value)) => return Eval::number(*value),
            Some(Node::Call(op, args)) => (*op, args.as_ref()),
            Some(Node::Select(test, yes, no)) => {
                let condition = checked!(self.eval::<LOADING>(*test, state, depth + 1)).value();
                checked!(Self::steps::<LOADING>(state, 1));
                return Eval::number(if condition != 0.0 { *yes } else { *no });
            }
            Some(Node::Sequence(body, value)) => {
                for &instruction in body {
                    checked!(self.eval::<LOADING>(instruction, state, depth + 1));
                }
                checked!(Self::steps::<LOADING>(state, 1));
                if depth == MAX_DEPTH {
                    return Eval::fault(state, "Watch call depth limit exceeded");
                }
                return Eval::number(*value);
            }
            Some(Node::ScalarBinary(op, left, right)) => {
                if depth < MAX_DEPTH - 1 {
                    checked!(Self::steps::<LOADING>(state, left.steps() + right.steps()));
                    return Eval::number(binary(*op, left.read(state), right.read(state)));
                }
                let left = checked!(left.eval::<LOADING>(state, depth + 1)).value();
                let right = checked!(right.eval::<LOADING>(state, depth + 1)).value();
                return Eval::number(binary(*op, left, right));
            }
            Some(Node::Read(block, offset)) => {
                let offset =
                    checked!(self.memory_offset::<LOADING>(state, *offset, depth)).as_offset();
                return Eval::number(state.read(*block, offset));
            }
            Some(Node::Write(block, offset, value)) => {
                let offset =
                    checked!(self.memory_offset::<LOADING>(state, *offset, depth)).as_offset();
                let value = checked!(self.eval::<LOADING>(*value, state, depth + 1)).value();
                state.write(*block, offset, value);
                return Eval::number(value);
            }
            Some(Node::ReadTemporary(offset)) => {
                let offset =
                    checked!(self.memory_offset::<LOADING>(state, *offset, depth)).as_offset();
                return Eval::number(state.read_temporary(offset as i32));
            }
            Some(Node::WriteTemporaryAndReturn(offset, input, result)) => {
                if depth >= MAX_DEPTH - 1 {
                    checked!(Self::steps::<LOADING>(state, 1));
                    return Eval::fault(state, "Watch call depth limit exceeded");
                }
                checked!(Self::steps::<LOADING>(state, 3));
                let input = checked!(self.eval::<LOADING>(*input, state, depth + 2)).value();
                state.write_temporary(*offset, input);
                checked!(Self::steps::<LOADING>(state, 1));
                return Eval::number(*result);
            }
            Some(Node::WriteTemporary(offset, value)) => {
                let offset =
                    checked!(self.memory_offset::<LOADING>(state, *offset, depth)).as_offset();
                let value = checked!(self.eval::<LOADING>(*value, state, depth + 1)).value();
                state.write_temporary(offset as i32, value);
                return Eval::number(value);
            }
            Some(Node::WriteValue(block, offset, value)) => {
                if depth == MAX_DEPTH {
                    return Eval::fault(state, "Watch call depth limit exceeded");
                }
                checked!(Self::steps::<LOADING>(state, 3));
                if *block == TEMPORARY_BLOCK {
                    state.write_temporary(*offset, *value);
                } else {
                    state.write(*block, i64::from(*offset), *value);
                }
                return Eval::number(*value);
            }
            Some(Node::DirectMemory(op, block, offset, value)) => {
                checked!(Self::steps::<LOADING>(state, 2));
                if depth == MAX_DEPTH {
                    return Eval::fault(state, "Watch call depth limit exceeded");
                }
                let value = match value {
                    Some(node) => checked!(self.eval::<LOADING>(*node, state, depth + 1)).value(),
                    None => 0.0,
                };
                return Eval::number(access_memory(state, *op, *block, i64::from(*offset), value));
            }
            Some(Node::ShiftedMemory(index)) => {
                let memory = &self.shifted_memory[*index];
                if depth == MAX_DEPTH {
                    return Eval::fault(state, "Watch call depth limit exceeded");
                }
                checked!(Self::steps::<LOADING>(state, 2));
                let index = checked!(self.eval::<LOADING>(memory.index, state, depth + 1)).value();
                checked!(Self::steps::<LOADING>(state, 1));
                let offset = memory.offset(index);
                if matches!(memory.mode, self::Memory::Get) {
                    return Eval::number(state.read(memory.block, offset));
                }
                let value = match memory.value {
                    Some(node) => checked!(self.eval::<LOADING>(node, state, depth + 1)).value(),
                    None => 0.0,
                };
                return Eval::number(access_memory(
                    state,
                    memory.mode,
                    memory.block,
                    offset,
                    value,
                ));
            }
            None => return Eval::fault(state, format!("Missing callback node {node}")),
        };
        let eval = |state: &mut State, id| self.eval::<LOADING>(id, state, depth + 1);
        use Op::*;
        Eval::number(match op {
            If => {
                let condition = checked!(eval(state, args[0])).value();
                return eval(state, args[if condition != 0.0 { 1 } else { 2 }]);
            }
            And | Or => {
                let find = matches!(op, Or);
                let mut last = flag(!find);
                for &arg in args {
                    let value = checked!(eval(state, arg)).value();
                    last = value;
                    if (value != 0.0) == find {
                        return Eval::number(value);
                    }
                }
                last
            }
            Execute | Execute0 => {
                let mut value = 0.0;
                for &arg in args {
                    value = checked!(eval(state, arg)).value();
                }
                if matches!(op, Execute) { value } else { 0.0 }
            }
            Block => {
                let result = eval(state, args[0]);
                match result.tag() {
                    0 | Eval::FAULT => return result,
                    tag => {
                        let count = (tag - Eval::BREAK_BASE) as usize;
                        if count == 1 {
                            return Eval::number(result.value());
                        }
                        return Eval::branch(count.saturating_sub(1), result.value());
                    }
                }
            }
            Break => {
                let count = checked!(eval(state, args[0])).value() as usize;
                let value = checked!(eval(state, args[1])).value();
                return Eval::branch(count, value);
            }
            While | DoWhile => {
                let (test, body) = if matches!(op, DoWhile) {
                    checked!(eval(state, args[0]));
                    (args[1], args[0])
                } else {
                    (args[0], args[1])
                };
                while checked!(eval(state, test)).value() != 0.0 {
                    checked!(eval(state, body));
                }
                0.0
            }
            JumpLoop => {
                let mut next = 0;
                loop {
                    let Some(&branch) = args.get(next) else {
                        break 0.0;
                    };
                    let value = checked!(eval(state, branch)).value();
                    if next == args.len() - 1 {
                        break value;
                    }
                    let index = value as usize;
                    if value != index as f32 {
                        break 0.0;
                    }
                    next = index;
                }
            }
            Switch | SwitchWithDefault | SwitchInteger | SwitchIntegerWithDefault => {
                let key = checked!(eval(state, args[0])).value();
                let branches = &args[1..];
                let (branches, default) =
                    if matches!(op, SwitchWithDefault | SwitchIntegerWithDefault) {
                        let (&default, rest) = branches.split_last().unwrap();
                        (rest, Some(default))
                    } else {
                        (branches, None)
                    };
                let branch = if matches!(op, SwitchInteger | SwitchIntegerWithDefault) {
                    let i = key as usize;
                    branches.get(i).copied().filter(|_| i as f32 == key)
                } else {
                    let mut found = None;
                    for pair in branches.as_chunks::<2>().0 {
                        if checked!(eval(state, pair[0])).value() == key {
                            found = Some(pair[1]);
                            break;
                        }
                    }
                    found
                };
                match branch.or(default) {
                    Some(branch) => return eval(state, branch),
                    None => 0.0,
                }
            }
            Add | Subtract | Multiply | Divide | Mod | Rem | Power => {
                let (&first, rest) = match args.split_first() {
                    Some(parts) => parts,
                    None => return Eval::number(flag(matches!(op, Multiply | Divide | Power))),
                };
                let mut value = checked!(eval(state, first)).value();
                for &arg in rest {
                    let b = checked!(eval(state, arg)).value();
                    value = binary(op, value, b);
                }
                value
            }
            Spawn => {
                let archetype = checked!(eval(state, args[0])).value() as usize;
                if args.len() > 4097 {
                    return Eval::fault(state, "Spawn has too many arguments");
                }
                let mut values = Vec::with_capacity(args.len() - 1);
                for &arg in &args[1..] {
                    values.push(checked!(eval(state, arg)).value());
                }
                if let Err(error) = state.enqueue(archetype, values) {
                    return Eval::fault(state, error);
                }
                0.0
            }
            Memory(mode, address) => {
                let mut values = [0.0; 5];
                for (&id, value) in args.iter().zip(&mut values) {
                    *value = checked!(eval(state, id)).value();
                }
                memory(state, mode, address, &values)
            }
            _ => {
                let mut values = [0.0; 19];
                for (&id, value) in args.iter().zip(&mut values) {
                    *value = checked!(eval(state, id)).value();
                }
                self.eager(op, &values, args.len(), state)
            }
        })
    }

    // the instructions with one argument that only read it and the chart's timing
    fn is_unary(op: Op) -> bool {
        use Op::*;
        matches!(
            op,
            Abs | Arccos
                | Arcsin
                | Arctan
                | BeatToBPM
                | BeatToStartingBeat
                | BeatToStartingTime
                | BeatToTime
                | Ceil
                | Cos
                | Cosh
                | Degree
                | Ease(_)
                | Floor
                | Frac
                | Log
                | Negate
                | Not
                | Radian
                | Round
                | Sign
                | Sin
                | Sinh
                | Tan
                | Tanh
                | TimeToScaledTime
                | TimeToTimeScale
                | TimeToStartingTime
                | TimeToStartingScaledTime
                | Trunc
        )
    }

    #[inline(always)]
    fn unary(op: Op, x: f32, state: &State) -> f32 {
        use Op::*;
        match op {
            Abs => x.abs(),
            Arccos => x.acos(),
            Arcsin => x.asin(),
            Arctan => x.atan(),
            BeatToBPM => state.timing.bpm(x).0,
            BeatToStartingBeat => state.timing.bpm(x).1,
            BeatToStartingTime => state.timing.bpm(x).2,
            BeatToTime => state.timing.beat_time(x) as f32,
            Ceil => x.ceil(),
            Cos => x.cos(),
            Cosh => x.cosh(),
            Degree => x.to_degrees(),
            Ease(ease) => ease.at(x),
            Floor => x.floor(),
            Frac => x - x.floor(),
            Log => x.ln(),
            Negate => -x,
            Not => flag(x == 0.0),
            Radian => x.to_radians(),
            Round => x.round_ties_even(),
            Sign => flag(x > 0.0) - flag(x < 0.0),
            Sin => x.sin(),
            Sinh => x.sinh(),
            Tan => x.tan(),
            Tanh => x.tanh(),
            TimeToScaledTime => state.timing.scale(x).0,
            TimeToTimeScale => state.timing.scale(x).1,
            TimeToStartingTime => state.timing.scale(x).2,
            TimeToStartingScaledTime => state.timing.scale(x).3,
            Trunc => x.trunc(),
            _ => unreachable!(),
        }
    }

    fn eager(&self, op: Op, a: &[f32; 19], count: usize, state: &mut State) -> f32 {
        use Op::*;
        let [x, y, z, w, q, ..] = *a;
        let unlerp = || (z - x) / (y - x);
        if Self::is_unary(op) {
            return Self::unary(op, x, state);
        }
        match op {
            Arctan2 => x.atan2(y),
            Clamp => clamp(x, y, z),
            Copy => {
                state.copy(x as i32, y as i64, z as i32, w as i64, q as i64);
                0.0
            }
            Equal | NotEqual | Greater | GreaterOr | Less | LessOr | Min | Max => binary(op, x, y),
            Lerp => lerp(x, y, z),
            LerpClamped => lerp(x, y, clamp(z, 0.0, 1.0)),
            Random => lerp(x, y, state.random()),
            RandomInteger => x.trunc() + ((y.trunc() - x.trunc()) * state.random()).floor(),
            Remap => lerp(z, w, (q - x) / (y - x)),
            RemapClamped => lerp(z, w, clamp((q - x) / (y - x), 0.0, 1.0)),
            Unlerp => unlerp(),
            UnlerpClamped => clamp(unlerp(), 0.0, 1.0),
            StreamGetNextKey | StreamGetPreviousKey | StreamGetValue | StreamHas => {
                let stream = state
                    .replay
                    .as_ref()
                    .and_then(|replay| replay.streams.get(&(x as i32)));
                match op {
                    StreamGetNextKey => stream.map_or(y, |stream| stream.next(y)),
                    StreamGetPreviousKey => stream.map_or(y, |stream| stream.previous(y)),
                    StreamGetValue => stream.map_or(0.0, |stream| stream.value(y)),
                    StreamHas => u8::from(stream.is_some_and(|stream| stream.has(y))) as f32,
                    _ => unreachable!(),
                }
            }
            AddLifeScheduled | DebugLog | DebugPause => 0.0,
            Judge | JudgeSimple => {
                let d = x - y;
                if matches!(op, JudgeSimple) {
                    if d.abs() <= z {
                        1.0
                    } else if d.abs() <= w {
                        2.0
                    } else if d.abs() <= q {
                        3.0
                    } else {
                        0.0
                    }
                } else if d >= z && d <= w {
                    1.0
                } else if d >= q && d <= a[5] {
                    2.0
                } else if d >= a[6] && d <= a[7] {
                    3.0
                } else {
                    0.0
                }
            }
            HasSkinSprite => flag(state.has_skin(x)),
            HasEffectClip => flag(state.has_audio(x)),
            HasParticleEffect => flag(state.has_particle(x)),
            Draw | DrawCurvedB | DrawCurvedBT | DrawCurvedL | DrawCurvedLR | DrawCurvedR
            | DrawCurvedT => {
                let curve = match op {
                    DrawCurvedB => "B",
                    DrawCurvedBT => "BT",
                    DrawCurvedL => "L",
                    DrawCurvedLR => "LR",
                    DrawCurvedR => "R",
                    DrawCurvedT => "T",
                    _ => "",
                };
                state.draw(&a[..count], curve);
                0.0
            }
            PlayScheduled => state.schedule("play", x, y, z),
            PlayLoopedScheduled => state.schedule("loop", x, y, 0.0),
            StopLoopedScheduled => state.schedule("stop", x, y, 0.0),
            SpawnParticleEffect => state.spawn_particle(a),
            MoveParticleEffect => {
                state.move_particle(x, &a[1..9]);
                0.0
            }
            DestroyParticleEffect => {
                state.destroy_particle(x);
                0.0
            }
            _ => unreachable!(),
        }
    }
}

#[inline(always)]
fn binary(op: Op, x: f32, y: f32) -> f32 {
    use Op::*;
    match op {
        Add => x + y,
        Subtract => x - y,
        Multiply => x * y,
        Divide => x / y,
        Mod => modulo(x, y),
        Rem => x % y,
        Power => x.powf(y),
        Equal => flag(x == y),
        NotEqual => flag(x != y),
        Greater => flag(x > y),
        GreaterOr => flag(x >= y),
        Less => flag(x < y),
        LessOr => flag(x <= y),
        Min => x.min(y),
        Max => x.max(y),
        _ => unreachable!(),
    }
}

fn memory(state: &mut State, op: Memory, address: Address, a: &[f32; 5]) -> f32 {
    let id = a[0] as i32;
    if a[0] != id as f32 {
        return 0.0;
    }
    let i = i64::from(a[1] as i32);
    let (id, i, value) = match address {
        Address::Direct => (id, i, a[2]),
        Address::Shifted => (
            id,
            i + i64::from(a[2] as i32) * i64::from(a[3] as i32),
            a[4],
        ),
        Address::Pointed => (
            state.read(id, i) as i32,
            i64::from(state.read(id, i + 1) as i32) + i64::from(a[2] as i32),
            a[3],
        ),
    };
    access_memory(state, op, id, i, value)
}

fn access_memory(state: &mut State, op: Memory, id: i32, i: i64, value: f32) -> f32 {
    if matches!(op, Memory::Set) {
        state.write(id, i, value);
        return value;
    }
    let old = state.read(id, i);
    let next = match op {
        Memory::Get => return old,
        Memory::Set => unreachable!(),
        Memory::Add => old + value,
        Memory::Subtract => old - value,
        Memory::Multiply => old * value,
        Memory::Divide => old / value,
        Memory::Mod => modulo(old, value),
        Memory::Rem => old % value,
        Memory::Power => old.powf(value),
        Memory::Increment(_) => old + 1.0,
        Memory::Decrement(_) => old - 1.0,
    };
    state.write(id, i, next);
    match op {
        Memory::Increment(true) | Memory::Decrement(true) => old,
        _ => next,
    }
}
