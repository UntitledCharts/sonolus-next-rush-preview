use crate::{
    data::{RawNode, Result},
    math::{Ease, clamp, lerp},
    runtime::{OPTION_BLOCK, State, TEMPORARY_BLOCK},
};
use std::collections::HashMap;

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

pub struct Program {
    nodes: Vec<Node>,
    shifted_memory: Vec<ShiftedMemory>,
}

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
                        let found = match opcodes.get(func.as_str()) {
                            Some(&found) => found,
                            None => *opcodes.entry(func.clone()).or_insert(opcode(&func)),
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
        Ok(Self {
            nodes,
            shifted_memory,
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

    fn eager(&self, op: Op, a: &[f32; 19], count: usize, state: &mut State) -> f32 {
        use Op::*;
        let [x, y, z, w, q, ..] = *a;
        let unlerp = || (z - x) / (y - x);
        match op {
            Abs => x.abs(),
            Arccos => x.acos(),
            Arcsin => x.asin(),
            Arctan => x.atan(),
            Arctan2 => x.atan2(y),
            BeatToBPM => state.timing.bpm(x).0,
            BeatToStartingBeat => state.timing.bpm(x).1,
            BeatToStartingTime => state.timing.bpm(x).2,
            BeatToTime => state.timing.beat_time(x) as f32,
            Ceil => x.ceil(),
            Clamp => clamp(x, y, z),
            Cos => x.cos(),
            Cosh => x.cosh(),
            Copy => {
                state.copy(x as i32, y as i64, z as i32, w as i64, q as i64);
                0.0
            }
            Degree => x.to_degrees(),
            Ease(ease) => ease.at(x),
            Equal | NotEqual | Greater | GreaterOr | Less | LessOr | Min | Max => binary(op, x, y),
            Floor => x.floor(),
            Frac => x - x.floor(),
            Lerp => lerp(x, y, z),
            LerpClamped => lerp(x, y, clamp(z, 0.0, 1.0)),
            Log => x.ln(),
            Negate => -x,
            Not => flag(x == 0.0),
            Radian => x.to_radians(),
            Random => lerp(x, y, state.random()),
            RandomInteger => x.trunc() + ((y.trunc() - x.trunc()) * state.random()).floor(),
            Remap => lerp(z, w, (q - x) / (y - x)),
            RemapClamped => lerp(z, w, clamp((q - x) / (y - x), 0.0, 1.0)),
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
