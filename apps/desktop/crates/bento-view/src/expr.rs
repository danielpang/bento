//! What an attribute in braces works out to: arithmetic, comparisons and a choice between
//! two values, over the names a view's `State` declares. There are no loops and no calls but
//! a fixed few, so reading and working one out always ends.

use std::fmt;

use crate::MAX_VALUE_BYTES;

/// How deep an expression may nest.
const MAX_DEPTH: usize = 32;

#[derive(Clone, Debug, PartialEq)]
pub enum Val {
    Number(f64),
    Text(String),
    Flag(bool),
}

impl Val {
    pub fn truthy(&self) -> bool {
        match self {
            Val::Flag(on) => *on,
            Val::Number(n) => *n != 0.0,
            Val::Text(s) => !s.is_empty(),
        }
    }
}

/// A number as a person reads it: no noise from how it is stored.
pub fn shown(n: f64) -> String {
    let rounded = (n * 1e6).round() / 1e6;
    // Past what six decimals can be taken of, and a zero that kept a sign.
    let rounded = if !rounded.is_finite() { n } else if rounded == 0.0 { 0.0 } else { rounded };
    if rounded.fract() == 0.0 && rounded.abs() < 1e15 {
        format!("{rounded:.0}")
    } else {
        rounded.to_string()
    }
}

impl fmt::Display for Val {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Val::Number(n) => f.write_str(&shown(*n)),
            Val::Text(s) => f.write_str(s),
            Val::Flag(on) => write!(f, "{on}"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Op {
    Or,
    And,
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
    Add,
    Sub,
    Mul,
    Div,
    Rem,
}

#[derive(Clone, Debug, PartialEq)]
enum Node {
    Value(Val),
    Name(String),
    Not(Box<Node>),
    Negate(Box<Node>),
    Pair(Op, Box<Node>, Box<Node>),
    Either(Box<Node>, Box<Node>, Box<Node>),
    Call(Call, Vec<Node>),
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Call {
    Round,
    Floor,
    Ceil,
    Abs,
    Min,
    Max,
}

impl Call {
    fn named(name: &str) -> Option<Call> {
        Some(match name {
            "round" => Call::Round,
            "floor" => Call::Floor,
            "ceil" => Call::Ceil,
            "abs" => Call::Abs,
            "min" => Call::Min,
            "max" => Call::Max,
            _ => return None,
        })
    }
}

/// An expression that was read and can be worked out.
#[derive(Clone, Debug, PartialEq)]
pub struct Expr(Node);

/// Reads an expression, or says in a few words why it cannot be read.
pub fn read(src: &str) -> Result<Expr, String> {
    let mut reader = Reader { src, at: 0 };
    let node = reader.either(0)?;
    reader.space();
    match reader.rest().chars().next() {
        None => Ok(Expr(node)),
        Some(c) => Err(format!("`{c}` is not expected here")),
    }
}

impl Expr {
    /// The names it reads, each once.
    pub fn names(&self) -> Vec<&str> {
        fn walk<'a>(node: &'a Node, into: &mut Vec<&'a str>) {
            match node {
                Node::Value(_) => {}
                Node::Name(name) => {
                    if !into.contains(&name.as_str()) {
                        into.push(name);
                    }
                }
                Node::Not(a) | Node::Negate(a) => walk(a, into),
                Node::Pair(_, a, b) => {
                    walk(a, into);
                    walk(b, into);
                }
                Node::Either(a, b, c) => {
                    walk(a, into);
                    walk(b, into);
                    walk(c, into);
                }
                Node::Call(_, args) => args.iter().for_each(|arg| walk(arg, into)),
            }
        }
        let mut names = Vec::new();
        walk(&self.0, &mut names);
        names
    }

    /// The words written in it, which are the only words it can answer with besides a
    /// value's own.
    pub fn texts(&self) -> Vec<&str> {
        fn walk<'a>(node: &'a Node, into: &mut Vec<&'a str>) {
            match node {
                Node::Value(Val::Text(words)) => into.push(words),
                Node::Value(_) | Node::Name(_) => {}
                Node::Not(a) | Node::Negate(a) => walk(a, into),
                Node::Pair(_, a, b) => [a, b].into_iter().for_each(|n| walk(n, into)),
                Node::Either(a, b, c) => [a, b, c].into_iter().for_each(|n| walk(n, into)),
                Node::Call(_, args) => args.iter().for_each(|arg| walk(arg, into)),
            }
        }
        let mut texts = Vec::new();
        walk(&self.0, &mut texts);
        texts
    }

    /// What it works out to with `value` answering for each name. None when a name is
    /// unknown, a value is of the wrong kind, or the answer is not a number anyone can read.
    pub fn eval(&self, value: &dyn Fn(&str) -> Option<Val>) -> Option<Val> {
        eval(&self.0, value)
    }
}

fn number(value: Val) -> Option<f64> {
    match value {
        Val::Number(n) => Some(n),
        _ => None,
    }
}

fn finite(n: f64) -> Option<Val> {
    n.is_finite().then_some(Val::Number(n))
}

fn eval(node: &Node, value: &dyn Fn(&str) -> Option<Val>) -> Option<Val> {
    match node {
        Node::Value(v) => Some(v.clone()),
        Node::Name(name) => value(name),
        Node::Not(a) => Some(Val::Flag(!eval(a, value)?.truthy())),
        Node::Negate(a) => finite(-number(eval(a, value)?)?),
        Node::Either(test, yes, no) => eval(if eval(test, value)?.truthy() { yes } else { no }, value),
        Node::Pair(Op::Or, a, b) => {
            let a = eval(a, value)?;
            if a.truthy() { Some(a) } else { eval(b, value) }
        }
        Node::Pair(Op::And, a, b) => {
            let a = eval(a, value)?;
            if a.truthy() { eval(b, value) } else { Some(a) }
        }
        Node::Pair(op, a, b) => pair(*op, eval(a, value)?, eval(b, value)?),
        Node::Call(call, args) => {
            let args: Option<Vec<f64>> = args.iter().map(|arg| number(eval(arg, value)?)).collect();
            let args = args?;
            finite(match (call, args.as_slice()) {
                (Call::Round, [n]) => n.round(),
                (Call::Round, [n, places]) if (0.0..=6.0).contains(places) => {
                    let scale = 10f64.powi(*places as i32);
                    (n * scale).round() / scale
                }
                (Call::Floor, [n]) => n.floor(),
                (Call::Ceil, [n]) => n.ceil(),
                (Call::Abs, [n]) => n.abs(),
                (Call::Min, [first, rest @ ..]) => rest.iter().fold(*first, |a, b| a.min(*b)),
                (Call::Max, [first, rest @ ..]) => rest.iter().fold(*first, |a, b| a.max(*b)),
                _ => return None,
            })
        }
    }
}

fn pair(op: Op, a: Val, b: Val) -> Option<Val> {
    match (op, a, b) {
        (Op::Eq, a, b) => Some(Val::Flag(a == b)),
        (Op::Ne, a, b) => Some(Val::Flag(a != b)),
        (Op::Add, Val::Number(a), Val::Number(b)) => finite(a + b),
        // Words joined to anything are words.
        (Op::Add, a @ Val::Text(_), b) | (Op::Add, a, b @ Val::Text(_)) => {
            let joined = format!("{a}{b}");
            (joined.len() <= MAX_VALUE_BYTES).then_some(Val::Text(joined))
        }
        (op, Val::Number(a), Val::Number(b)) => match op {
            Op::Lt => Some(Val::Flag(a < b)),
            Op::Le => Some(Val::Flag(a <= b)),
            Op::Gt => Some(Val::Flag(a > b)),
            Op::Ge => Some(Val::Flag(a >= b)),
            Op::Sub => finite(a - b),
            Op::Mul => finite(a * b),
            Op::Div => finite(a / b),
            Op::Rem => finite(a % b),
            _ => None,
        },
        _ => None,
    }
}

struct Reader<'a> {
    src: &'a str,
    at: usize,
}

impl<'a> Reader<'a> {
    fn rest(&self) -> &'a str {
        &self.src[self.at..]
    }

    fn space(&mut self) {
        self.at += self.rest().len() - self.rest().trim_start().len();
    }

    /// Takes `word` if it is next, and it is not the start of a longer operator.
    fn take(&mut self, word: &str) -> bool {
        self.space();
        if self.rest().starts_with(word) {
            self.at += word.len();
            true
        } else {
            false
        }
    }

    fn deeper(depth: usize) -> Result<usize, String> {
        if depth >= MAX_DEPTH { Err("it nests too deep".to_owned()) } else { Ok(depth + 1) }
    }

    fn either(&mut self, depth: usize) -> Result<Node, String> {
        let depth = Self::deeper(depth)?;
        let test = self.pairs(0, depth)?;
        if !self.take("?") {
            return Ok(test);
        }
        let yes = self.either(depth)?;
        if !self.take(":") {
            return Err("a `?` needs a `:` after its first value".to_owned());
        }
        let no = self.either(depth)?;
        Ok(Node::Either(Box::new(test), Box::new(yes), Box::new(no)))
    }

    /// The operators of one level, loosest first. A longer spelling comes before a shorter
    /// one it starts with.
    const LEVELS: [&'static [(&'static str, Op)]; 6] = [
        &[("||", Op::Or)],
        &[("&&", Op::And)],
        &[("===", Op::Eq), ("!==", Op::Ne), ("==", Op::Eq), ("!=", Op::Ne)],
        &[("<=", Op::Le), (">=", Op::Ge), ("<", Op::Lt), (">", Op::Gt)],
        &[("+", Op::Add), ("-", Op::Sub)],
        &[("*", Op::Mul), ("/", Op::Div), ("%", Op::Rem)],
    ];

    fn pairs(&mut self, level: usize, depth: usize) -> Result<Node, String> {
        let Some(ops) = Self::LEVELS.get(level) else { return self.unary(depth) };
        let mut left = self.pairs(level + 1, depth)?;
        while let Some((_, op)) = ops.iter().find(|(word, _)| self.take(word)) {
            let right = self.pairs(level + 1, depth)?;
            left = Node::Pair(*op, Box::new(left), Box::new(right));
        }
        Ok(left)
    }

    fn unary(&mut self, depth: usize) -> Result<Node, String> {
        let depth = Self::deeper(depth)?;
        self.space();
        if self.rest().starts_with('!') && !self.rest().starts_with("!=") {
            self.at += 1;
            return Ok(Node::Not(Box::new(self.unary(depth)?)));
        }
        if self.take("-") {
            return Ok(Node::Negate(Box::new(self.unary(depth)?)));
        }
        self.primary(depth)
    }

    fn primary(&mut self, depth: usize) -> Result<Node, String> {
        self.space();
        let rest = self.rest();
        let Some(first) = rest.chars().next() else {
            return Err("it ends where a value is expected".to_owned());
        };
        if first == '(' {
            self.at += 1;
            let inner = self.either(depth)?;
            return if self.take(")") { Ok(inner) } else { Err("a `(` is not closed".to_owned()) };
        }
        if matches!(first, '"' | '\'') {
            let Some(end) = rest[1..].find(first) else {
                return Err("a quote is not closed".to_owned());
            };
            self.at += end + 2;
            return Ok(Node::Value(Val::Text(rest[1..=end].to_owned())));
        }
        if first.is_ascii_digit() || first == '.' {
            let end = rest.find(|c: char| !c.is_ascii_digit() && c != '.').unwrap_or(rest.len());
            let not_one = || format!("`{}` is not a number", &rest[..end]);
            let n = rest[..end].parse::<f64>().ok().filter(|n| n.is_finite()).ok_or_else(not_one)?;
            self.at += end;
            return Ok(Node::Value(Val::Number(n)));
        }
        if first.is_ascii_alphabetic() || first == '_' {
            let end = rest.find(|c: char| !c.is_ascii_alphanumeric() && c != '_').unwrap_or(rest.len());
            let name = &rest[..end];
            self.at += end;
            return match name {
                "true" => Ok(Node::Value(Val::Flag(true))),
                "false" => Ok(Node::Value(Val::Flag(false))),
                _ if self.take("(") => self.call(name, depth),
                _ => Ok(Node::Name(name.to_owned())),
            };
        }
        Err(format!("`{first}` is not expected here"))
    }

    fn call(&mut self, name: &str, depth: usize) -> Result<Node, String> {
        let Some(call) = Call::named(name) else {
            return Err(format!("`{name}` is not one of round, floor, ceil, abs, min, max"));
        };
        let mut args = Vec::new();
        if self.take(")") {
            return Ok(Node::Call(call, args));
        }
        loop {
            args.push(self.either(depth)?);
            if self.take(")") {
                return Ok(Node::Call(call, args));
            }
            if !self.take(",") {
                return Err(format!("`{name}(` is not closed"));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn worked(src: &str) -> Option<String> {
        let names = |name: &str| match name {
            "runs" => Some(Val::Number(10.0)),
            "cold" => Some(Val::Flag(true)),
            "driver" => Some(Val::Text("docker".into())),
            _ => None,
        };
        read(src).ok()?.eval(&names).map(|v| v.to_string())
    }

    #[test]
    fn arithmetic_binds_as_it_does_on_paper() {
        assert_eq!(worked("1 + 2 * 3").as_deref(), Some("7"));
        assert_eq!(worked("(1 + 2) * 3").as_deref(), Some("9"));
        assert_eq!(worked("runs * 4.8").as_deref(), Some("48"));
        assert_eq!(worked("-runs + 1").as_deref(), Some("-9"));
        assert_eq!(worked("0.1 + 0.2").as_deref(), Some("0.3"));
        assert_eq!(worked("round(runs / 3, 2)").as_deref(), Some("3.33"));
        assert_eq!(worked("max(1, runs, 4) - min(2, 3)").as_deref(), Some("8"));
    }

    #[test]
    fn a_choice_and_a_comparison_read_the_declared_values() {
        assert_eq!(worked("cold ? runs * 48 : runs * 6").as_deref(), Some("480"));
        assert_eq!(worked("driver == 'docker' && runs >= 10").as_deref(), Some("true"));
        assert_eq!(worked("!cold || runs < 5").as_deref(), Some("false"));
        assert_eq!(worked("runs + ' runs on ' + driver").as_deref(), Some("10 runs on docker"));
        assert_eq!(worked("runs !== 10").as_deref(), Some("false"));
    }

    #[test]
    fn what_cannot_be_worked_out_is_nothing_and_never_a_panic() {
        for src in ["runs / 0", "missing + 1", "driver * 2", "round()", "runs > 'a'"] {
            assert_eq!(worked(src), None, "{src}");
        }
        for src in ["", "1 +", "(1", "'open", "1 2", "alert(1)", "a ? b", "é", "1..2", &"(".repeat(500), &"!".repeat(500), &"1+".repeat(5000)] {
            assert!(read(src).is_err(), "{src}");
        }
        assert!(read(&"(".repeat(500)).unwrap_err().contains("too deep"));
    }

    #[test]
    fn a_comparison_binds_tighter_than_an_equality_and_a_zero_has_no_sign() {
        assert_eq!(worked("cold == runs > 5").as_deref(), Some("true"));
        assert_eq!(worked("0 * -1").as_deref(), Some("0"));
        assert_eq!(worked("round(0 - 0.4)").as_deref(), Some("0"));
        assert!(!shown(1e305).contains("inf"));
        assert!(read(&"9".repeat(400)).is_err());
    }

    #[test]
    fn words_joined_past_a_value_s_length_are_nothing() {
        let long = "x".repeat(MAX_VALUE_BYTES / 2 + 1);
        let names = |_: &str| Some(Val::Text(long.clone()));
        assert!(read("a + 'b'").unwrap().eval(&names).is_some());
        assert_eq!(read("a + a").unwrap().eval(&names), None);
        assert_eq!(read("'a.png' + (x ? 'b' : 'c')").unwrap().texts(), ["a.png", "b", "c"]);
    }

    #[test]
    fn the_names_an_expression_reads_are_listed_once() {
        assert_eq!(read("a + b * a > max(c, 1) ? d : 'e'").unwrap().names(), ["a", "b", "c", "d"]);
    }
}
