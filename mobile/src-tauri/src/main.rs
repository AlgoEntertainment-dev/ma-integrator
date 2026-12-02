// スマホ版を、PC の上で試しに動かすときの入口（スマホでは、lib.rs の run が、そのまま入口になる）
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    maic_mobile_lib::run()
}
