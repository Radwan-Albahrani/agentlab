import os
import shutil
import subprocess

import pytest
from conftest import IMAGE, load_script

clone = load_script('agent-git-worktree')
GIT = shutil.which('git') or 'git'
ENV = {'GIT_AUTHOR_NAME': 'a', 'GIT_AUTHOR_EMAIL': 'a@x', 'GIT_COMMITTER_NAME': 'a', 'GIT_COMMITTER_EMAIL': 'a@x'}


def git(cwd, *args):
    return subprocess.run([GIT, *args], cwd=cwd, check=True, capture_output=True, text=True, env={**os.environ, **ENV})


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w') as f:
        f.write(text)


@pytest.fixture
def repo(tmp_path, monkeypatch):
    """A main checkout with installed dependencies, a build cache, untracked junk and an uncommitted edit, and a
    commit ahead of it for the new worktree."""
    main = tmp_path / 'main'
    os.makedirs(main)
    git(main, 'init', '-q', '-b', 'main')
    write(f'{main}/.gitignore', 'node_modules/\n.turbo/\ndist/\n')
    write(f'{main}/app.js', 'v1')
    write(f'{main}/lib.js', 'same')
    git(main, 'add', '.')
    git(main, 'commit', '-qm', 'one')
    git(main, 'branch', 'feature')
    write(f'{main}/app.js', 'v2')
    git(main, 'commit', '-qam', 'two')
    git(main, 'checkout', '-q', 'feature')  # the main checkout sits on the older commit
    write(f'{main}/node_modules/react/index.js', 'react')
    write(f'{main}/dist/out.js', 'built')
    write(f'{main}/.turbo/cache/x.tar.zst', 'cache')
    write(f'{main}/scratch.txt', 'untracked junk')
    write(f'{main}/lib.js', 'edited in main, not committed')
    monkeypatch.chdir(main)
    monkeypatch.setattr(clone, 'GIT', GIT)
    monkeypatch.setattr(clone, 'CLONE', ['cp', '-a'])  # this test disk has no reflinks: the same steps, copied
    monkeypatch.setenv('GIT_AUTHOR_NAME', 'a')
    return main


def files(path):
    out = set()
    for d, dirs, names in os.walk(path):
        dirs[:] = [x for x in dirs if x != '.git']
        out |= {os.path.relpath(os.path.join(d, n), path) for n in names if n != '.git'}
    return out


def test_a_worktree_is_a_clone_of_the_main_checkout_checked_out_at_its_target(repo, tmp_path):
    wt = tmp_path / 'wt'
    assert clone.main(['add', str(wt), 'main']) == 0
    assert files(wt) == {'.gitignore', 'app.js', 'lib.js', 'node_modules/react/index.js', 'dist/out.js'}
    assert (wt / 'app.js').read_text() == 'v2'  # the target's, not the main checkout's
    assert (wt / 'lib.js').read_text() == 'same'  # the main checkout's uncommitted edit stays there
    assert git(wt, 'status', '--porcelain').stdout == ''
    git(repo, 'worktree', 'remove', str(wt))  # an ordinary worktree: plain git removes it
    assert not wt.exists()


def test_a_disk_that_cannot_clone_gets_a_plain_worktree(repo, tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(clone, 'CLONE', ['false'])
    wt = tmp_path / 'wt'
    assert clone.main(['add', '-b', 'topic', str(wt), 'main']) == 0
    assert files(wt) == {'.gitignore', 'app.js', 'lib.js'} and (wt / 'app.js').read_text() == 'v2'
    assert git(wt, 'status', '--porcelain').stdout == '' and 'a plain checkout instead' in capsys.readouterr().err


def test_no_checkout_is_kept_where_nothing_was_cloned(repo, tmp_path, monkeypatch):
    monkeypatch.setattr(clone, 'CLONE', ['false'])
    wt = tmp_path / 'wt'
    assert clone.main(['add', '--no-checkout', str(wt), 'main']) == 0
    assert files(wt) == set()


def test_a_failing_add_is_gits_own_answer(repo, tmp_path):
    assert clone.main(['add', str(tmp_path / 'wt'), 'no-such-branch']) != 0


def run_shim(args, tmp_path):
    fake = tmp_path / 'fake'
    fake.write_text('#!/bin/sh\necho "$(basename "$0") $PWD $*"\n')
    fake.chmod(0o755)
    env = {**os.environ, 'AGENT_GIT_WORKTREE': str(fake), 'AGENT_REAL_GIT': str(fake)}
    out = subprocess.run(
        ['bash', os.path.join(IMAGE, 'agent-git'), *args], capture_output=True, text=True, env=env, check=False
    )
    return out.stdout.strip()


def test_the_shim_sends_only_worktree_add_to_the_cloner(tmp_path):
    here = tmp_path / 'repo'
    here.mkdir()
    assert run_shim(['-C', str(here), 'worktree', 'add', 'x', 'main'], tmp_path) == f'fake {here} add x main'
    assert run_shim(['worktree', 'add', '-b', 't', 'x'], tmp_path).endswith('add -b t x')
    assert run_shim(['worktree', 'remove', 'x'], tmp_path).endswith('worktree remove x')  # plain git
    assert run_shim(['status', '--short'], tmp_path).endswith('status --short')
