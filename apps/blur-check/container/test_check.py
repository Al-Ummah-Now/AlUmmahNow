"""The rules of the check, with stand-in models. Run: python test_check.py"""
import unittest
from unittest import mock

import numpy as np

import check as c


class Fake:
    """One person who walks to the right; `p` says what the look at each asked picture answers."""

    def __init__(self, p=lambda i: 1.0, nobody=0.0, sure=0.9, people=True, age=None, girl=-1.0):
        self.age, self.girl = age, girl
        self.p, self.nobody, self.sure, self.there, self.asked, self.seen = p, nobody, sure, people, 0, 0

    def people(self, frame):
        self.seen += 1
        x = 10 + self.seen
        b = np.array([[x, 10, x + 40, 90]], float) if self.there else np.zeros((0, 4))
        return b, np.array([self.sure] * len(b))

    def women(self, pictures, earlier=None):
        out = [self.p(self.asked + i) for i in range(len(pictures))]
        self.asked += len(pictures)
        return np.array(out), np.full(len(pictures), self.nobody), np.full(len(pictures), self.girl)

    def under_ten(self, frame, boxes, asked):
        return [self.age] * len(asked)


def scene(seconds, seed=0, contrast=1.0):
    f = np.random.default_rng(seed).integers(0, 255, (6, 12, 3), np.uint8).repeat(20, 0).repeat(20, 1)
    return [(f * contrast).astype(np.uint8)] * int(seconds * 25)


def person(*numbers):
    v = np.array(numbers, float)
    return v / np.linalg.norm(v)


class Large(c.Models):
    """The real use of both models, with stand-ins for their answers: the small one is unsure of everybody, the large one knows."""

    WOMAN, MAN = person(1, 0, 0.1), person(0, 1, 0.1)

    def __init__(self):
        words = {f"{k}_{w}": np.zeros((1, 3)) for k in "wg" for w in ("woman", "man", "girl", "boy", "none")}
        self.steps = dict(words, scale=1.0, small=np.zeros(3), small_b=0.0, large=np.array([9.0, -9.0, 0]), large_b=0.0)
        self.small, self.large, self.asked = "small", "large", []

    def _vectors(self, what, model, pictures):
        if what == "large":
            self.asked += [tuple(p) for p in pictures]
        return np.array(pictures, float)


LEFT, RIGHT = np.array([0, 0, 40, 90.0]), np.array([60, 0, 100, 90.0])


class SameAnswer(unittest.TestCase):
    def setUp(self):
        self.m, self.e = Large(), c.Earlier(25)

    def look(self, n, *there):
        """Who is where in picture `n`: gives the answers, and how many the large model gave."""
        before = len(self.m.asked)
        self.e.at(n, [box for _, box in there])
        p = self.m.women([who for who, _ in there], self.e)[0]
        return [round(float(x)) for x in p], len(self.m.asked) - before

    def test_the_same_person_at_the_same_place_is_asked_once_in_a_while(self):
        w = (self.m.WOMAN, LEFT)
        self.assertEqual([self.look(n, w)[1] for n in (0, 15, 30, 45, 60)], [1, 0, 0, 1, 0], "an answer is never used for longer than 1.2 s")

    def test_two_people_who_change_places_do_not_get_each_others_answer(self):
        # They differ little, so that each is alike enough to the other: only the most alike look tells them apart
        a, b = person(1, 0.9, 0), person(0.9, 1, 0)
        self.assertGreater(a @ b, c.ALIKE)
        self.assertEqual(self.look(0, (a, LEFT), (b, RIGHT)), ([1, 0], 2))
        self.assertEqual(self.look(15, (a, RIGHT), (b, LEFT)), ([1, 0], 2), "both are asked again")
        self.assertEqual(self.look(30, (a, RIGHT), (b, LEFT)), ([1, 0], 0), "and then known at their new places")

    def test_somebody_else_at_the_place_is_asked(self):
        self.look(0, (self.m.WOMAN, LEFT))
        self.assertEqual(self.look(15, (self.m.MAN, LEFT)), ([0], 1))

    def test_the_same_looks_at_another_place_are_asked(self):
        self.look(0, (self.m.WOMAN, LEFT))
        self.assertEqual(self.look(15, (self.m.WOMAN, RIGHT))[1], 1)

    def test_an_answer_of_the_small_model_is_not_passed_on(self):
        self.e.at(0, [LEFT])
        self.e.keep(0, self.m.WOMAN)
        self.assertEqual(self.look(15, (self.m.WOMAN, LEFT))[1], 1)

    def test_nothing_is_passed_on_over_a_cut(self):
        seen = []

        class Look(Fake):
            def women(self, pictures, earlier=None):
                seen.append((earlier.n, len(earlier.looks)))
                for i in range(len(pictures)):
                    earlier.keep(i, np.ones(1), 1.0)
                return super().women(pictures)

        c.check(scene(2, 1) + scene(2, 2), 25, Look())
        looks = dict(seen)
        self.assertEqual(looks[50], 0, "the first look after the cut")
        self.assertGreater(looks[15], 0)

    def test_a_single_picture_needs_no_earlier_looks(self):
        self.assertEqual(round(float(self.m.women([self.m.WOMAN])[0][0])), 1)


class Check(unittest.TestCase):
    def test_follows_one_person_and_asks_about_twice_a_second(self):
        m = Fake()
        t = c.check(scene(6), 25, m)
        self.assertEqual(len(t), 1)
        self.assertTrue(t[0]["blur"].all())
        self.assertEqual(t[0]["n"][-1], 149, "the last picture is looked at too")
        self.assertLessEqual(m.asked, 12)

    def test_a_man_is_not_blurred_and_a_thing_is_nobody(self):
        self.assertFalse(c.check(scene(3), 25, Fake(lambda i: 0.0))[0]["blur"].any())
        self.assertFalse(c.check(scene(3), 25, Fake(lambda i: 0.5, nobody=0.95))[0]["blur"].any())

    def test_nobody_needs_more_than_a_doubt_where_a_woman_is_likely(self):
        on = lambda p, nobody: c.check(scene(3), 25, Fake(lambda i: p, nobody=nobody))[0]["blur"].any()
        self.assertTrue(on(0.5, 0.85), "up to 90% it may be somebody")
        self.assertTrue(on(0.7, 0.99), "a likely woman stays, whatever the descriptions say")
        self.assertFalse(on(0.55, 0.95))

    def test_a_young_girl_by_the_one_setting(self):
        on = lambda seconds, young, **how: c.check(scene(seconds), 25, Fake(**how), young)[0]["blur"].any()
        self.assertEqual(c.YOUNG, "sure")
        self.assertFalse(on(3, "sure", age=0.85))
        self.assertTrue(on(0.4, "sure", age=0.85), "one look at her face says nothing")
        for how in (dict(age=0.7, girl=1.0), dict(girl=1.0)):
            self.assertTrue(on(3, "sure", **how), how)
            self.assertFalse(on(3, "cant_tell", **how), how)
        for how in (dict(age=0.3, girl=1.0), dict(girl=-0.1)):
            self.assertTrue(on(3, "cant_tell", **how), how)
        with self.assertRaises(ValueError):
            on(1, "perhaps")

    def test_a_cut_starts_again(self):
        t = c.check(scene(2, 1) + scene(2, 2), 25, Fake())
        self.assertEqual([(k["n"][0], k["n"][-1]) for k in t], [(0, 49), (50, 99)], "the pictures on both sides of the cut are looked at")

    def test_a_dark_picture_starts_again_at_every_look_but_loses_nobody(self):
        t = c.check(scene(3, contrast=0.2), 25, Fake())
        self.assertGreater(len(t), 10)
        self.assertEqual(sorted({n for k in t for n in k["n"]}), [*range(0, 75, 5), 74])
        self.assertTrue(all(k["blur"].all() for k in t))

    def test_one_doubtful_look_does_not_open_a_gap(self):
        # Sure at both ends, not in between: gaps up to two seconds stay blurred
        k = dict(n=list(range(0, 500, 5)), at=list(range(0, 500, 10)), nobody=[0.0], young=[])
        k["p"] = [0.0 if 150 <= a < 230 else 1.0 for a in k["at"]]
        self.assertTrue(c.blurred(k, 25).all())
        with mock.patch.object(c, "GAP", 0):
            self.assertFalse(c.blurred(k, 25).all(), "it is the gap rule that closes it")
        k["p"] = [0.0 if 100 <= a < 400 else 1.0 for a in k["at"]]
        self.assertFalse(c.blurred(k, 25).all())

    def test_starts_from_a_weak_find_and_survives_nothing(self):
        self.assertEqual(len(c.check(scene(1), 25, Fake(sure=0.31))), 1)
        self.assertEqual(c.check(scene(1), 25, Fake(sure=0.29)), [])
        self.assertEqual(c.check(scene(1), 25, Fake(people=False)), [])
        self.assertEqual(c.check([], 25, Fake()), [])

    def test_an_unreadable_file_is_an_error_not_an_empty_answer(self):
        with self.assertRaises(ValueError):
            c.pictures("/nowhere.mp4")


if __name__ == "__main__":
    unittest.main()
